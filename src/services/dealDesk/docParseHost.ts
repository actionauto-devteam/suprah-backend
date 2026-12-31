/**
 * Host for the document-parse worker. One job at a time. Timeouts kill the worker.
 */
import fs from 'fs';
import path from 'path';
import { Worker } from 'worker_threads';

const JOB_TIMEOUT_MS = 20_000;

let worker: Worker | null = null;
let seq = 0;
let chain: Promise<unknown> = Promise.resolve();

function workerPath(): { filename: string; execArgv?: string[] } {
  const js = path.join(__dirname, 'docParseWorker.js');
  if (fs.existsSync(js)) return { filename: js };
  return {
    filename: path.join(__dirname, 'docParseWorker.ts'),
    execArgv: ['-r', 'ts-node/register/transpile-only'],
  };
}

function spawnWorker(): Worker {
  const resolved = workerPath();
  const next = new Worker(resolved.filename, { execArgv: resolved.execArgv });
  next.on('error', () => {
    if (worker === next) worker = null;
  });
  next.on('exit', () => {
    if (worker === next) worker = null;
  });
  return next;
}

function getWorker(): Worker {
  if (!worker) worker = spawnWorker();
  return worker;
}

async function terminateWorker(): Promise<void> {
  const current = worker;
  worker = null;
  if (!current) return;
  try {
    await current.terminate();
  } catch {
    // Already stopped.
  }
}

export async function shutdownDocParseWorker(): Promise<void> {
  await terminateWorker();
}

export function parseCreditDocumentOffLoop(input: {
  mime: string;
  kind: string;
  buffer: Buffer;
}): Promise<{ ok: true; data: Record<string, any>; text?: string } | { ok: false; reason: string }> {
  const run = async () => {
    const current = getWorker();
    const id = ++seq;
    return new Promise<{ ok: true; data: Record<string, any>; text?: string } | { ok: false; reason: string }>((resolve) => {
      const timer = setTimeout(() => {
        current.off('message', onMessage);
        void terminateWorker().then(() => resolve({ ok: false, reason: 'document parse timed out' }));
      }, JOB_TIMEOUT_MS);
      const onMessage = (msg: any) => {
        if (msg?.id !== id) return;
        clearTimeout(timer);
        current.off('message', onMessage);
        if (msg.ok) resolve({ ok: true, data: msg.data || {}, text: typeof msg.text === 'string' ? msg.text : undefined });
        else resolve({ ok: false, reason: msg.reason || 'document parse failed' });
      };
      current.on('message', onMessage);
      current.postMessage({ id, mime: input.mime, kind: input.kind, buffer: input.buffer });
    });
  };
  const next = chain.then(run, run);
  chain = next.then(() => undefined, () => undefined);
  return next;
}
