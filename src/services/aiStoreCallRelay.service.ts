import { IncomingMessage } from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import { authorizeRelay, hangupAiStoreCall, runAiStoreCallTurn } from './aiStoreCall.service';
import logger from '../utils/logger';

export const AI_STORE_CALL_RELAY_PATH = '/api/external-rep/conversation-relay';

export function attachAiStoreCallRelay(server: import('http').Server) {
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '', 'http://localhost');
    if (url.pathname !== AI_STORE_CALL_RELAY_PATH) return;
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });
  wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
    void handleRelaySocket(ws, req);
  });
  logger.info('✓ Deal Desk AI conversation relay ready');
}

async function handleRelaySocket(ws: WebSocket, req: IncomingMessage) {
  const url = new URL(req.url || '', 'http://localhost');
  const callId = url.searchParams.get('callId') || '';
  const token = url.searchParams.get('token') || '';
  const call = await authorizeRelay(callId, token).catch(() => null);
  if (!call) {
    ws.close(1008, 'Unauthorized');
    return;
  }

  let busy = false;
  ws.on('message', (raw) => {
    void (async () => {
      let frame: any;
      try { frame = JSON.parse(String(raw)); } catch { return; }
      if (frame?.type !== 'prompt' || frame?.last !== true || busy) return;
      busy = true;
      try {
        const fresh = await authorizeRelay(callId, token);
        if (!fresh) {
          ws.close(1008, 'Call ended');
          return;
        }
        const turn = await runAiStoreCallTurn(fresh, String(frame.voicePrompt || ''));
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'text', token: turn.say, last: true }));
          if (turn.end) ws.send(JSON.stringify({ type: 'end' }));
        }
        if (turn.end) await hangupAiStoreCall(fresh);
      } catch (err) {
        logger.warn({ err, callId }, '[AiStoreCall] relay turn failed');
      } finally {
        busy = false;
      }
    })();
  });
}
