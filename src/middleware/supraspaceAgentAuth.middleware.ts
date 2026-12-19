import { NextFunction, Request, Response } from 'express';
import { agentRequestIsAuthorized } from '../services/supraspaceAgentSettings.service';

/**
 * Bearer token for the SupraSpace agent bot.
 * Uses SUPRASPACE_AGENT_BOT_TOKEN when it is set. Otherwise the token is
 * hex(HMAC-SHA256(webhook secret, "suprah-agent-bot-token")).
 * 503 when neither is configured. The provided token is never logged.
 */
export async function requireSupraSpaceAgentBot(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const verdict = await agentRequestIsAuthorized(req.headers.authorization);
    if (verdict === 'unconfigured') {
      res.status(503).json({ success: false, message: 'Agent bot is not configured' });
      return;
    }
    if (verdict === 'rejected') {
      res.status(401).json({ success: false, message: 'Unauthorized' });
      return;
    }
    next();
  } catch (error) {
    next(error);
  }
}
