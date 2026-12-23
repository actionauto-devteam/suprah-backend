import type { ControlMetadata } from '../dealerscloudDryRun/types';
import type { RawDcAppointment } from '../../services/dealersCloudApptSync/normalize';
import type { SyncAction, SyncRunMode } from '../../services/dealersCloudApptSync/types';

export interface ApptBrowserPage {
  goto(url: string): Promise<void>;
  currentUrl(): Promise<string>;
  fillFirst(selectors: string[], value: string): Promise<string | null>;
  clickFirst(selectors: string[], allowWrite: boolean): Promise<string | null>;
  selectFirst(selectors: string[], value: string): Promise<string | null>;
  isVisible(selector: string): Promise<boolean>;
  evaluate<T>(fn: () => T): Promise<T>;
  dumpControls(scopeSelector?: string | null): Promise<ControlMetadata[]>;
  screenshot(path: string): Promise<void>;
  waitForTimeout(ms: number): Promise<void>;
  close(): Promise<void>;
}

export interface DcWritePlan {
  kind: 'create' | 'update' | 'cancel';
  dcLeadId: string;
  dcTaskId?: string | null;
  title: string;
  date: string;
  time: string;
  statusId: string;
  location: string;
  description: string;
  attendeeId: string;
}

export interface ApptSyncReport {
  mode: SyncRunMode;
  dryRun: boolean;
  wroteDealersCloud: boolean;
  wroteSuprah: boolean;
  generatedAt: string;
  counts: Record<string, number>;
  actions: Array<Pick<SyncAction, 'type' | 'reason' | 'suprahId' | 'dcTaskId' | 'dcLeadId' | 'leadId' | 'unmatchedLead' | 'conflict' | 'warning'>>;
  probe: ControlMetadata[] | null;
  screenshots: string[];
  warnings: string[];
  errors: string[];
  notes: string[];
}

export type { ControlMetadata, RawDcAppointment };
