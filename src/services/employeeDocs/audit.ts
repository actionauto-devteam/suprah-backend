import AuditLog from '../../models/AuditLog.model';

export async function writeEmployeeDocAudit(params: {
  entityId: string;
  action: 'CREATE' | 'UPDATE' | 'DELETE';
  reason: string;
  performedBy?: string;
  organizationId?: string;
  changes?: Record<string, unknown>;
}) {
  try {
    await AuditLog.create({
      entityType: 'EmployeeDocument',
      entityId: params.entityId,
      action: params.action,
      reason: params.reason,
      performedBy: params.performedBy,
      organizationId: params.organizationId,
      changes: params.changes,
    });
  } catch (error) {
    console.error('[employee-docs] AuditLog write failed', error);
  }
}
