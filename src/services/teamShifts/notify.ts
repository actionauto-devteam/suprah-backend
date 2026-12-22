import CrmUser from '../../models/CrmUser.model';
import { safeCreateNotification } from '../../utils/safeNotification';
import { canManageTeamShifts } from './access';
import { activeStaffFilter } from './staff';

export async function notifyTeamShiftManagers(input: {
  dealershipId: string;
  excludeUserId?: string;
  type: 'time_off_requested' | 'time_off_canceled';
  title: string;
  message: string;
  requestId: string;
}) {
  try {
    const staff = await CrmUser.find(activeStaffFilter(input.dealershipId))
      .select('_id role department payrollAccess organizationId email isSystem');
    const recipients = [];
    for (const person of staff) {
      if (input.excludeUserId && String(person._id) === String(input.excludeUserId)) continue;
      if (await canManageTeamShifts(person)) recipients.push(person);
    }
    await Promise.all(recipients.map((person) => safeCreateNotification({
      userId: String(person._id),
      organizationId: input.dealershipId,
      type: input.type,
      title: input.title,
      message: input.message,
      metadata: { requestId: input.requestId, route: '/crm/hr/time-off' },
    })));
  } catch {
    // Notification failures must never block time-off workflow.
  }
}

export async function notifyTimeOffEmployee(input: {
  dealershipId: string;
  userId: string;
  type: 'time_off_approved' | 'time_off_denied' | 'time_off_canceled';
  title: string;
  message: string;
  requestId: string;
}) {
  try {
    await safeCreateNotification({
      userId: input.userId,
      organizationId: input.dealershipId,
      type: input.type,
      title: input.title,
      message: input.message,
      metadata: { requestId: input.requestId, route: '/crm/hr/time-off' },
    });
  } catch {
    // Notification failures must never block time-off workflow.
  }
}
