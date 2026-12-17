import type { IncomingMessage, ServerResponse } from 'node:http';

const clients = new Set<ServerResponse>();
let heartbeatTimer: NodeJS.Timeout | null = null;
let healthTickTimer: NodeJS.Timeout | null = null;

function ensureTimers(): void {
  if (!heartbeatTimer) {
    heartbeatTimer = setInterval(() => {
      for (const res of clients) {
        try {
          res.write(': ping\n\n');
        } catch {
          clients.delete(res);
        }
      }
    }, 15_000);
    heartbeatTimer.unref();
  }
  if (!healthTickTimer) {
    // 30s: every health tick makes each open tab re-fetch
    // /api/sections (and re-probe section health behind it), so
    // the tick rate is a direct bandwidth multiplier per tab.
    healthTickTimer = setInterval(() => {
      if (clients.size > 0) publishLiveEvent('health');
    }, 30_000);
    healthTickTimer.unref();
  }
}

export function publishLiveEvent(topic: string): void {
  if (clients.size === 0) return;
  const payload = `event: update\ndata: ${JSON.stringify({ topic, at: Date.now() })}\n\n`;
  for (const res of clients) {
    try {
      res.write(payload);
    } catch {
      clients.delete(res);
    }
  }
}

export function handleLiveEvents(req: IncomingMessage, res: ServerResponse): void {
  ensureTimers();
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.write(`event: ready\ndata: ${JSON.stringify({ ok: true, at: Date.now() })}\n\n`);
  clients.add(res);

  const cleanup = () => {
    clients.delete(res);
  };
  req.on('close', cleanup);
  res.on('close', cleanup);
  res.on('error', cleanup);
}
