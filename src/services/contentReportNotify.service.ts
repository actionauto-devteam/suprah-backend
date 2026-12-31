import User from '../models/User.model';
import { notifyOrgAdmins, safeCreateNotification } from '../utils/safeNotification';
import { SUPPORT_EMAIL } from '../utils/userMessages';
import emailService from './email.service';
import logger from '../utils/logger';

export async function notifyReportCreated(report: {
  id: string;
  organizationId: string;
  surface: string;
  reason: string;
  reporterRole: string;
}): Promise<void> {
  const title = 'New content report';
  const message = `A ${report.reporterRole} reported a ${report.surface} message for ${report.reason}.`;
  const metadata = {
    reportId: report.id,
    surface: report.surface,
    reason: report.reason,
  };

  try {
    await notifyOrgAdmins(
      report.organizationId,
      'admin_system_alert',
      title,
      message,
      metadata,
    );
  } catch (error) {
    logger.warn({ err: error instanceof Error ? error.message : 'error' }, '[AppSafety] Org admin report notice failed');
  }

  const { isDemoWorkspaceOrg } = await import('./demoWorkspace.service');
  if (await isDemoWorkspaceOrg(report.organizationId)) {
    return;
  }

  try {
    const superAdmins = await User.find({ role: 'super_admin', isActive: true }).select('_id organizationId').lean();
    await Promise.all(
      superAdmins.map((admin) =>
        safeCreateNotification({
          userId: String(admin._id),
          organizationId: String(admin.organizationId || report.organizationId),
          type: 'admin_system_alert',
          title,
          message,
          metadata,
        }),
      ),
    );
  } catch (error) {
    logger.warn({ err: error instanceof Error ? error.message : 'error' }, '[AppSafety] Super admin report notice failed');
  }

  try {
    await emailService.sendEmail({
      to: SUPPORT_EMAIL,
      organizationId: report.organizationId,
      subject: `Suprah content report ${report.id}`,
      text: [
        'A content report was submitted.',
        `Report: ${report.id}`,
        `Organization: ${report.organizationId}`,
        `Surface: ${report.surface}`,
        `Reason: ${report.reason}`,
        `Reporter role: ${report.reporterRole}`,
      ].join('\n'),
    });
  } catch (error) {
    logger.warn({ err: error instanceof Error ? error.message : 'error' }, '[AppSafety] Support report email failed');
  }
}
