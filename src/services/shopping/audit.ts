import { ShoppingValuationAudit } from '../../models/ShoppingValuationAudit.model';
import logger from '../../utils/logger';

export async function writeShoppingAudit(input: {
  organizationId: string;
  action: string;
  actorType: 'staff' | 'customer' | 'assistant' | 'system';
  actorId?: string | null;
  lookupId?: string | null;
  details?: Record<string, unknown>;
}): Promise<void> {
  try {
    await ShoppingValuationAudit.create({
      organizationId: input.organizationId,
      action: input.action,
      actorType: input.actorType,
      actorId: input.actorId ?? null,
      lookupId: input.lookupId ?? null,
      details: input.details ?? {},
    });
  } catch (error) {
    logger.warn({ reason: error instanceof Error ? error.name : 'error' }, '[Shopping] Audit write failed');
  }
}
