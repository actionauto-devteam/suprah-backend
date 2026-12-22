import { safeCreateNotification } from '../../utils/safeNotification';

export async function notifyEmployeeDocument(
  userId: string,
  organizationId: string,
  type: 'employee_document_assigned' | 'employee_document_reminder' | 'employee_document_submitted' | 'employee_document_completed',
  title: string,
  message: string,
  assignmentId: string,
) {
  await safeCreateNotification({
    userId,
    organizationId,
    type,
    title,
    message,
    metadata: { assignmentId, route: '/crm/hr/documents' },
  });
}
