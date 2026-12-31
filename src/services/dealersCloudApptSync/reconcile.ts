import { fieldsEqual, hashSyncedFields } from './hash';
import { toUtcIsoMinute } from './timezone';
import type {
  DcAppointmentSnapshot,
  ReconcileInput,
  ReconcileResult,
  SuprahAppointmentSnapshot,
  SyncAction,
  SyncActionType,
} from './types';

function emptyCounts(): Record<SyncActionType, number> {
  return {
    noop: 0,
    link: 0,
    import_dc: 0,
    update_suprah_from_dc: 0,
    create_dc: 0,
    update_dc: 0,
    cancel_dc: 0,
    skip: 0,
    warn: 0,
    error: 0,
  };
}

function minuteKey(dcLeadId: string | null, startTimeUtc: string): string | null {
  if (!dcLeadId) return null;
  try {
    return `${dcLeadId}|${toUtcIsoMinute(startTimeUtc)}`;
  } catch {
    return null;
  }
}

function uniqueIndex<T>(rows: T[], keyFn: (row: T) => string | null): Map<string, T> {
  const buckets = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyFn(row);
    if (!key) continue;
    const list = buckets.get(key) || [];
    list.push(row);
    buckets.set(key, list);
  }
  const unique = new Map<string, T>();
  for (const [key, list] of buckets) {
    if (list.length === 1) unique.set(key, list[0]);
  }
  return unique;
}

function pairByTaskId(
  suprah: SuprahAppointmentSnapshot[],
  dealersCloud: DcAppointmentSnapshot[],
): {
  pairs: Array<{ suprah: SuprahAppointmentSnapshot; dc: DcAppointmentSnapshot }>;
  unmatchedSuprah: SuprahAppointmentSnapshot[];
  unmatchedDc: DcAppointmentSnapshot[];
} {
  const dcByTask = new Map<string, DcAppointmentSnapshot>();
  for (const row of dealersCloud) {
    if (row.taskId) dcByTask.set(row.taskId, row);
  }
  const usedDc = new Set<string>();
  const usedSuprah = new Set<string>();
  const pairs: Array<{ suprah: SuprahAppointmentSnapshot; dc: DcAppointmentSnapshot }> = [];

  for (const row of suprah) {
    if (!row.dcTaskId) continue;
    const dc = dcByTask.get(row.dcTaskId);
    if (!dc) continue;
    pairs.push({ suprah: row, dc });
    usedDc.add(dc.taskId);
    usedSuprah.add(row.id);
  }

  return {
    pairs,
    unmatchedSuprah: suprah.filter((row) => !usedSuprah.has(row.id)),
    unmatchedDc: dealersCloud.filter((row) => !usedDc.has(row.taskId)),
  };
}

function fallbackPairs(
  unmatchedSuprah: SuprahAppointmentSnapshot[],
  unmatchedDc: DcAppointmentSnapshot[],
): {
  pairs: Array<{ suprah: SuprahAppointmentSnapshot; dc: DcAppointmentSnapshot }>;
  unmatchedSuprah: SuprahAppointmentSnapshot[];
  unmatchedDc: DcAppointmentSnapshot[];
} {
  const dcUnique = uniqueIndex(unmatchedDc, (row) => minuteKey(row.leadId, row.fields.startTimeUtc));
  const suprahUnique = uniqueIndex(unmatchedSuprah, (row) => minuteKey(row.dcLeadId, row.fields.startTimeUtc));
  const usedDc = new Set<string>();
  const usedSuprah = new Set<string>();
  const pairs: Array<{ suprah: SuprahAppointmentSnapshot; dc: DcAppointmentSnapshot }> = [];

  for (const [key, dc] of dcUnique) {
    const suprah = suprahUnique.get(key);
    if (!suprah) continue;
    if (suprah.dcTaskId && suprah.dcTaskId !== dc.taskId) continue;
    pairs.push({ suprah, dc });
    usedDc.add(dc.taskId);
    usedSuprah.add(suprah.id);
  }

  return {
    pairs,
    unmatchedSuprah: unmatchedSuprah.filter((row) => !usedSuprah.has(row.id)),
    unmatchedDc: unmatchedDc.filter((row) => !usedDc.has(row.taskId)),
  };
}

function staffReadyForDcWrite(
  row: SuprahAppointmentSnapshot,
  staffByDcAttendeeId: ReconcileInput['staffByDcAttendeeId'],
): string | null {
  const key = row.fields.salespersonKey || row.dcAttendeeId || '';
  if (!key) return 'Suprah appointment has no salesperson to map onto a DealersCloud attendee.';
  const mapped = Object.values(staffByDcAttendeeId).some(
    (staff) => staff.userId === key || staff.crmUserId === key || staff.dcAttendeeId === key,
  );
  if (!mapped && !row.dcAttendeeId) {
    return `No DealersCloud staff mapping for salesperson ${key}.`;
  }
  return null;
}

function reconcilePair(
  suprah: SuprahAppointmentSnapshot,
  dc: DcAppointmentSnapshot,
  input: ReconcileInput,
): SyncAction[] {
  const actions: SyncAction[] = [];
  const suprahHash = hashSyncedFields(suprah.fields);
  const dcHash = hashSyncedFields(dc.fields);
  const linked = Boolean(suprah.dcTaskId);

  if (!linked) {
    actions.push({
      type: 'link',
      reason: 'Matched DealersCloud appointment by lead and start time.',
      suprahId: suprah.id,
      dcTaskId: dc.taskId,
      dcLeadId: dc.leadId,
      leadId: suprah.leadId,
      fields: suprah.fields,
    });
  }

  if (fieldsEqual(suprah.fields, dc.fields)) {
    actions.push({
      type: 'noop',
      reason: 'Synced fields already match.',
      suprahId: suprah.id,
      dcTaskId: dc.taskId,
      dcLeadId: dc.leadId,
      leadId: suprah.leadId,
    });
    return actions;
  }

  const suprahChanged = suprah.lastSyncedSuprahHash ? suprahHash !== suprah.lastSyncedSuprahHash : true;
  const dcChanged = suprah.lastSyncedDcHash ? dcHash !== suprah.lastSyncedDcHash : true;

  if (!suprahChanged && dcChanged) {
    actions.push({
      type: 'update_suprah_from_dc',
      reason: 'DealersCloud changed and Suprah has not diverged.',
      suprahId: suprah.id,
      dcTaskId: dc.taskId,
      dcLeadId: dc.leadId,
      leadId: suprah.leadId,
      fields: dc.fields,
    });
    return actions;
  }

  const staffWarning = staffReadyForDcWrite(suprah, input.staffByDcAttendeeId);
  if (suprah.fields.status === 'cancelled') {
    if (staffWarning && !suprah.dcLeadId && !dc.leadId) {
      actions.push({
        type: 'skip',
        reason: 'Cancelled Suprah appointment has no DealersCloud lead id.',
        suprahId: suprah.id,
        dcTaskId: dc.taskId,
        warning: staffWarning,
      });
      return actions;
    }
    actions.push({
      type: 'cancel_dc',
      reason: suprahChanged && dcChanged
        ? 'Both sides changed; Suprah cancellation wins.'
        : 'Suprah cancelled the appointment.',
      suprahId: suprah.id,
      dcTaskId: dc.taskId,
      dcLeadId: dc.leadId || suprah.dcLeadId,
      leadId: suprah.leadId,
      fields: suprah.fields,
      conflict: suprahChanged && dcChanged,
    });
    return actions;
  }

  if (staffWarning) {
    actions.push({
      type: 'skip',
      reason: staffWarning,
      suprahId: suprah.id,
      dcTaskId: dc.taskId,
      dcLeadId: dc.leadId || suprah.dcLeadId,
      warning: staffWarning,
    });
    return actions;
  }

  actions.push({
    type: 'update_dc',
    reason: suprahChanged && dcChanged
      ? 'Both sides changed; Suprah wins.'
      : 'Suprah changed and DealersCloud should be updated.',
    suprahId: suprah.id,
    dcTaskId: dc.taskId,
    dcLeadId: dc.leadId || suprah.dcLeadId,
    leadId: suprah.leadId,
    fields: suprah.fields,
    conflict: Boolean(suprahChanged && dcChanged),
  });
  return actions;
}

export function reconcileAppointments(input: ReconcileInput): ReconcileResult {
  const actions: SyncAction[] = [];
  const primary = pairByTaskId(input.suprah, input.dealersCloud);
  const fallback = fallbackPairs(primary.unmatchedSuprah, primary.unmatchedDc);

  for (const pair of [...primary.pairs, ...fallback.pairs]) {
    try {
      actions.push(...reconcilePair(pair.suprah, pair.dc, input));
    } catch (err) {
      actions.push({
        type: 'error',
        reason: err instanceof Error ? err.message : String(err),
        suprahId: pair.suprah.id,
        dcTaskId: pair.dc.taskId,
      });
    }
  }

  for (const dc of fallback.unmatchedDc) {
    try {
      if (Number.isNaN(new Date(dc.fields.startTimeUtc).getTime())) {
        throw new Error(`DealersCloud appointment ${dc.taskId} has an invalid start time.`);
      }
      const lead = dc.leadId ? input.leadsByDcId[dc.leadId] : undefined;
      actions.push({
        type: 'import_dc',
        reason: lead
          ? 'New DealersCloud appointment linked to a Suprah lead.'
          : 'New DealersCloud appointment has no matching Suprah lead.',
        dcTaskId: dc.taskId,
        dcLeadId: dc.leadId,
        leadId: lead?.leadId ?? null,
        fields: dc.fields,
        unmatchedLead: !lead,
        warning: lead ? undefined : 'Imported without a Suprah lead link.',
      });
    } catch (err) {
      actions.push({
        type: 'error',
        reason: err instanceof Error ? err.message : String(err),
        dcTaskId: dc.taskId,
      });
    }
  }

  for (const suprah of fallback.unmatchedSuprah) {
    try {
      if (suprah.fields.status === 'cancelled' && !suprah.dcTaskId) {
        actions.push({
          type: 'noop',
          reason: 'Cancelled Suprah appointment was never linked to DealersCloud.',
          suprahId: suprah.id,
        });
        continue;
      }
      if (!suprah.dcLeadId) {
        actions.push({
          type: 'skip',
          reason: 'Suprah appointment has no DealersCloud lead id.',
          suprahId: suprah.id,
          leadId: suprah.leadId,
          warning: 'Skipped DealersCloud create because the lead is not linked.',
        });
        continue;
      }
      if (suprah.dcTaskId) {
        actions.push({
          type: 'warn',
          reason: 'Linked DealersCloud appointment was not found in the latest snapshot.',
          suprahId: suprah.id,
          dcTaskId: suprah.dcTaskId,
          dcLeadId: suprah.dcLeadId,
          warning: 'Suprah remains authoritative; a DealersCloud recreate is queued.',
        });
      }
      const staffWarning = staffReadyForDcWrite(suprah, input.staffByDcAttendeeId);
      if (staffWarning) {
        actions.push({
          type: 'skip',
          reason: staffWarning,
          suprahId: suprah.id,
          dcLeadId: suprah.dcLeadId,
          warning: staffWarning,
        });
        continue;
      }
      if (suprah.fields.status === 'cancelled') {
        actions.push({
          type: 'noop',
          reason: 'Cancelled Suprah appointment is already absent from DealersCloud.',
          suprahId: suprah.id,
          dcTaskId: suprah.dcTaskId,
        });
        continue;
      }
      actions.push({
        type: 'create_dc',
        reason: suprah.dcTaskId
          ? 'Suprah appointment is missing in DealersCloud and will be recreated.'
          : 'Suprah appointment is linked to a DealersCloud lead and needs a DealersCloud record.',
        suprahId: suprah.id,
        dcLeadId: suprah.dcLeadId,
        leadId: suprah.leadId,
        fields: suprah.fields,
      });
    } catch (err) {
      actions.push({
        type: 'error',
        reason: err instanceof Error ? err.message : String(err),
        suprahId: suprah.id,
      });
    }
  }

  const counts = emptyCounts();
  for (const action of actions) counts[action.type] += 1;
  return { actions, counts };
}

export function plannedMutations(actions: SyncAction[]): SyncAction[] {
  return actions.filter((action) =>
    ['import_dc', 'update_suprah_from_dc', 'create_dc', 'update_dc', 'cancel_dc', 'link'].includes(action.type),
  );
}
