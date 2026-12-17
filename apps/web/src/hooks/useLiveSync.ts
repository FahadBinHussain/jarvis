import { useEffect, useRef, useState } from 'react';
import { apiUrl } from '../config';

type Listener = (topic: string) => void;
type StatusListener = (connected: boolean) => void;

const listeners = new Set<Listener>();
const statusListeners = new Set<StatusListener>();
let sharedSource: EventSource | null = null;
let sharedConnected = false;

function setConnected(next: boolean): void {
  if (sharedConnected === next) return;
  sharedConnected = next;
  for (const fn of statusListeners) fn(next);
}

function ensureSource(): void {
  if (typeof window === 'undefined' || typeof EventSource === 'undefined') return;
  if (sharedSource) return;
  const es = new EventSource(apiUrl('/api/events'), { withCredentials: true });
  sharedSource = es;
  es.addEventListener('ready', () => setConnected(true));
  es.onopen = () => setConnected(true);
  es.onerror = () => setConnected(false);
  es.addEventListener('update', (ev) => {
    setConnected(true);
    let topic = '*';
    try {
      const parsed = JSON.parse((ev as MessageEvent).data) as { topic?: unknown };
      if (typeof parsed.topic === 'string') topic = parsed.topic;
    } catch {
      // keep wildcard
    }
    for (const fn of listeners) fn(topic);
  });
}

export function useLiveConnected(): boolean {
  const [connected, setLocal] = useState(sharedConnected);
  useEffect(() => {
    ensureSource();
    statusListeners.add(setLocal);
    setLocal(sharedConnected);
    return () => {
      statusListeners.delete(setLocal);
    };
  }, []);
  return connected;
}

export function useLiveSync(
  topics: string | readonly string[],
  onUpdate: () => void,
  intervalMs = 10_000,
): void {
  const fnRef = useRef(onUpdate);
  fnRef.current = onUpdate;
  const topicList = Array.isArray(topics) ? topics : [topics];
  const topicKey = topicList.join('|');

  useEffect(() => {
    ensureSource();
    const wanted = new Set(topicKey.split('|').filter(Boolean));
    let lastRunAt = 0;

    const trigger = () => {
      const now = Date.now();
      if (now - lastRunAt < 800) return;
      lastRunAt = now;
      fnRef.current();
    };

    const onEvent: Listener = (topic) => {
      if (wanted.has('*') || topic === '*' || wanted.has(topic)) {
        trigger();
      }
    };
    listeners.add(onEvent);

    const onWake = () => {
      if (document.visibilityState === 'visible') trigger();
    };
    document.addEventListener('visibilitychange', onWake);
    window.addEventListener('focus', onWake);

    const timer =
      intervalMs > 0
        ? window.setInterval(() => {
            if (document.visibilityState === 'visible') trigger();
          }, intervalMs)
        : null;

    return () => {
      listeners.delete(onEvent);
      document.removeEventListener('visibilitychange', onWake);
      window.removeEventListener('focus', onWake);
      if (timer !== null) window.clearInterval(timer);
    };
  }, [topicKey, intervalMs]);
}
