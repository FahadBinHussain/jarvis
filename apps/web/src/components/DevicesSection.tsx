import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  deleteDeviceAvatarApi,
  fetchDevices,
  probeDeviceCapabilities,
  RequestError,
  testDeviceSsh,
  uploadDeviceAvatarApi,
  type DeviceRow,
  type DevicesPayload,
} from '../api';
import { DeviceAvatar } from './DeviceAvatar';
import { cx } from '../cx';
import { apiUrl } from '../config';
import { getSessionToken } from '../api';
import { useLiveSync } from '../hooks/useLiveSync';
import Notice from './Notice';

const POLL_MS = 15_000;

function ago(iso: string | null): string | null {
  if (!iso) return null;
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  if (ms < 60_000) return 'just now';
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(min / 60);
  if (hr < 48) return `${hr}h ago`;
  return `${Math.round(hr / 24)}d ago`;
}

function statusOf(device: DeviceRow): { label: string; cls: string } {
  if (!device.tailscaleIp) return { label: 'not joined', cls: 'is-unjoined' };
  if (device.online === true) return { label: 'online', cls: 'is-online' };
  if (device.online === false) return { label: 'offline', cls: 'is-offline' };
  return { label: 'unknown', cls: 'is-unknown' };
}

function isAndroidDevice(device: DeviceRow): boolean {
  const n = `${device.name} ${device.hostname ?? ''} ${device.id}`.toLowerCase();
  return !device.sshUser || n.includes('xiaomi') || n.includes('android') || n.includes('pixel') || n.includes('samsung');
}

export default function DevicesSection({ active }: { active: boolean }): ReactNode {
  const [state, setState] = useState<
    | { phase: 'loading' }
    | { phase: 'error'; message: string; hint: string }
    | { phase: 'ready'; data: DevicesPayload }
  >({ phase: 'loading' });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionNote, setActionNote] = useState<{ kind: 'good' | 'bad'; title: string; body: string } | null>(null);
  const [streaming, setStreaming] = useState(false);
  const [screenMode, setScreenMode] = useState<'ssh' | 'adb'>('adb');
  const [screenTick, setScreenTick] = useState(0);
  const [screenLoaded, setScreenLoaded] = useState(false);
  const [screenError, setScreenError] = useState<string | null>(null);
  const [adbTransport, setAdbTransport] = useState<string | null>(null);
  const [textInput, setTextInput] = useState('');
  const timerRef = useRef<number | null>(null);
  const frameTimerRef = useRef<number | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const h264AbortRef = useRef<AbortController | null>(null);

  const load = useCallback(async (silent = false): Promise<void> => {
    try {
      const data = await fetchDevices();
      setState({ phase: 'ready', data });
    } catch (e) {
      if (silent) return;
      const err = e instanceof RequestError ? e : null;
      setState({
        phase: 'error',
        message: err?.message ?? (e instanceof Error ? e.message : String(e)),
        hint: err?.hint ?? 'check that the monitor api is running.',
      });
    }
  }, []);

  useLiveSync(
    ['devices'],
    () => {
      if (active) void load(true);
    },
    0,
  );

  useEffect(() => {
    if (!active) return;
    void load(false);
    timerRef.current = window.setInterval(() => void load(true), POLL_MS);
    return () => {
      if (timerRef.current !== null) window.clearInterval(timerRef.current);
      timerRef.current = null;
    };
  }, [active, load]);

  const clearFrameTimer = useCallback(() => {
    if (frameTimerRef.current !== null) {
      window.clearTimeout(frameTimerRef.current);
      frameTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    clearFrameTimer();
    return clearFrameTimer;
  }, [active, streaming, selectedId, screenMode, clearFrameTimer]);

  useEffect(() => {
    if (!active || !streaming || !selectedId || screenMode !== 'adb') {
      h264AbortRef.current?.abort();
      h264AbortRef.current = null;
      return;
    }
    const canvasEl = canvasRef.current;
    if (!canvasEl) return;
    if (typeof VideoDecoder === 'undefined' || typeof EncodedVideoChunk === 'undefined') {
      setScreenError('WebCodecs VideoDecoder is not supported in this browser — use Edge or Chrome.');
      return;
    }
    const ctx = canvasEl.getContext('2d');
    if (!ctx) {
      setScreenError('could not initialize 2D canvas context');
      return;
    }

    const ctrl = new AbortController();
    h264AbortRef.current = ctrl;

    let configured = false;
    let seenKey = false;
    let seenFrame = false;
    let ts = 0;

    const decoder = new VideoDecoder({
      output: (frame) => {
        if (!ctrl.signal.aborted) {
          if (canvasEl.width !== frame.displayWidth || canvasEl.height !== frame.displayHeight) {
            canvasEl.width = frame.displayWidth;
            canvasEl.height = frame.displayHeight;
          }
          ctx.drawImage(frame, 0, 0);
          if (!seenFrame) {
            seenFrame = true;
            setScreenLoaded(true);
          }
        }
        frame.close();
      },
      error: (err) => {
        if (!ctrl.signal.aborted) {
          setScreenError(`VideoDecoder error: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    });

    const concatBytes = (parts: Uint8Array[]): Uint8Array => {
      if (parts.length === 1) return parts[0]!;
      let total = 0;
      for (const p of parts) total += p.byteLength;
      const out = new Uint8Array(total);
      let off = 0;
      for (const p of parts) {
        out.set(p, off);
        off += p.byteLength;
      }
      return out;
    };

    const findStartCode = (buf: Uint8Array, from: number): number => {
      for (let i = from; i <= buf.byteLength - 4; i++) {
        if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 0 && buf[i + 3] === 1) return i;
      }
      return -1;
    };

    (async () => {
      try {
        const tok = getSessionToken();
        const r = await fetch(
          apiUrl(`/api/devices/${encodeURIComponent(selectedId)}/adb-h264`),
          {
            signal: ctrl.signal,
            credentials: 'same-origin',
            headers: tok ? { Authorization: `Bearer ${tok}` } : undefined,
          },
        );
        if (!r.ok) {
          const j = (await r.json().catch(() => null)) as { error?: string; fix?: string } | null;
          if (!ctrl.signal.aborted) {
            setScreenError(j?.error ? `${j.error}${j.fix ? ` — ${j.fix}` : ''}` : `HTTP ${r.status}`);
          }
          return;
        }
        const transport = r.headers.get('x-adb-transport');
        if (!ctrl.signal.aborted) setAdbTransport(transport);
        const reader = r.body?.getReader();
        if (!reader) {
          if (!ctrl.signal.aborted) setScreenError('browser did not return a readable stream');
          return;
        }
        let pending: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
        let auParts: Uint8Array[] = [];

        const pushNalu = (nalu: Uint8Array) => {
          const nalType = nalu.byteLength > 4 ? nalu[4]! & 0x1f : 0;
          if (nalType === 7 && nalu.byteLength >= 8) {
            const codec =
              'avc1.' +
              Array.from(nalu.subarray(5, 8))
                .map((b) => b.toString(16).padStart(2, '0'))
                .join('');
            if (!configured) {
              decoder.configure({ codec, optimizeForLatency: true });
              configured = true;
            }
          }
          auParts.push(nalu);
          if (nalType === 1 || nalType === 5) {
            const isKey = nalType === 5;
            if (isKey) seenKey = true;
            if (configured && seenKey && decoder.state === 'configured') {
              const data = concatBytes(auParts);
              decoder.decode(
                new EncodedVideoChunk({
                  type: isKey ? 'key' : 'delta',
                  timestamp: ts,
                  data,
                }),
              );
              ts += 33_333;
            }
            auParts = [];
          }
        };

        const drainPending = (flushTail: boolean) => {
          let s0 = findStartCode(pending, 0);
          if (s0 < 0) return;
          while (true) {
            const s1 = findStartCode(pending, s0 + 4);
            if (s1 < 0) break;
            pushNalu(pending.slice(s0, s1));
            s0 = s1;
          }
          if (flushTail && s0 >= 0 && pending.byteLength > s0 + 4) {
            pushNalu(pending.slice(s0));
            pending = new Uint8Array(0);
          } else if (s0 > 0) {
            pending = pending.slice(s0);
          }
        };

        while (!ctrl.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) {
            drainPending(true);
            break;
          }
          if (!value || value.byteLength === 0) continue;
          pending = pending.byteLength > 0 ? concatBytes([pending, value]) : value;
          drainPending(false);
        }
      } catch (e) {
        if (!ctrl.signal.aborted) {
          setScreenError(e instanceof Error ? e.message : String(e));
        }
      }
    })();

    return () => {
      ctrl.abort();
      if (h264AbortRef.current === ctrl) h264AbortRef.current = null;
      try {
        if (decoder.state !== 'closed') decoder.close();
      } catch {
        // ignore
      }
    };
  }, [active, streaming, selectedId, screenMode]);

  const sendAdbTap = useCallback(async (deviceId: string, nx: number, ny: number) => {
    const tok = getSessionToken();
    const r = await fetch(apiUrl(`/api/devices/${encodeURIComponent(deviceId)}/adb-input`), {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'content-type': 'application/json',
        ...(tok ? { Authorization: `Bearer ${tok}` } : {}),
      },
      body: JSON.stringify({ tapNorm: [nx, ny] }),
    });
    if (!r.ok) {
      const j = (await r.json().catch(() => null)) as { error?: string } | null;
      setScreenError(j?.error ?? `HTTP ${r.status}`);
    }
  }, []);

  const sendAdbInput = useCallback(async (deviceId: string, command: string) => {
    const tok = getSessionToken();
    const r = await fetch(apiUrl(`/api/devices/${encodeURIComponent(deviceId)}/adb-input`), {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'content-type': 'application/json',
        ...(tok ? { Authorization: `Bearer ${tok}` } : {}),
      },
      body: JSON.stringify({ command }),
    });
    if (!r.ok) {
      const j = (await r.json().catch(() => null)) as { error?: string } | null;
      setScreenError(j?.error ?? `HTTP ${r.status}`);
      return;
    }
    setScreenTick((n) => n + 1);
  }, []);

  const onPickAvatar = useCallback(
    async (deviceId: string, file: File | undefined) => {
      if (!file) return;
      setBusy(`avatar:${deviceId}`);
      try {
        const b64 = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => {
            const res = String(reader.result ?? '');
            resolve(res.includes(',') ? res.split(',')[1]! : res);
          };
          reader.onerror = () => reject(new Error('failed reading image file'));
          reader.readAsDataURL(file);
        });
        await uploadDeviceAvatarApi(deviceId, file.type || 'image/png', b64);
        await load(true);
        setActionNote({ kind: 'good', title: `updated image for ${deviceId}`, body: 'synced across Jarvis.' });
      } catch (e) {
        const err = e instanceof RequestError ? e : null;
        setActionNote({
          kind: 'bad',
          title: err?.message ?? (e instanceof Error ? e.message : String(e)),
          body: err?.hint ?? 'upload a PNG/JPEG/WebP under 1.5MB.',
        });
      } finally {
        setBusy(null);
      }
    },
    [load],
  );

  const onRemoveAvatar = useCallback(
    async (deviceId: string) => {
      setBusy(`avatar:${deviceId}`);
      try {
        await deleteDeviceAvatarApi(deviceId);
        await load(true);
      } finally {
        setBusy(null);
      }
    },
    [load],
  );

  async function copy(text: string, id: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(id);
      window.setTimeout(() => setCopied((c) => (c === id ? null : c)), 2000);
    } catch {
      setCopied(null);
    }
  }

  async function runAction(
    kind: string,
    id: string,
    fn: () => Promise<{ message?: string; hostname?: string; capabilities?: string[] }>,
  ): Promise<void> {
    const key = `${kind}:${id}`;
    setBusy(key);
    setActionNote(null);
    try {
      const result = await fn();
      const title =
        kind === 'test-ssh'
          ? `${id} answered ssh as ${result.hostname ?? '?'}`
          : `${id} capabilities: ${result.capabilities?.join(', ') || 'none'}`;
      setActionNote({ kind: 'good', title, body: result.message ?? '' });
    } catch (e) {
      const err = e instanceof RequestError ? e : null;
      setActionNote({
        kind: 'bad',
        title: `${kind} failed on ${id}`,
        body: err ? `${err.message} -- ${err.hint}` : e instanceof Error ? e.message : String(e),
      });
    } finally {
      setBusy(null);
    }
  }

  function openDevice(device: DeviceRow): void {
    clearFrameTimer();
    const android = isAndroidDevice(device);
    setSelectedId(device.id);
    setScreenMode(android ? 'adb' : 'ssh');
    setStreaming(android ? true : Boolean(device.tailscaleIp && device.online !== false));
    setScreenLoaded(false);
    setScreenError(null);
    setAdbTransport(null);
    setScreenTick((n) => n + 1);
    setActionNote(null);
  }

  if (state.phase === 'loading') {
    return (
      <div className="devices-loading" role="status">
        reading the tailnet…
      </div>
    );
  }

  if (state.phase === 'error') {
    return (
      <div className="devices-error">
        <Notice kind="bad" title={state.message} body={state.hint} />
      </div>
    );
  }

  const { data } = state;
  const selectedDevice = selectedId ? data.devices.find((d) => d.id === selectedId) ?? null : null;

  if (selectedDevice) {
    const st = statusOf(selectedDevice);
    const screenUrl =
      screenMode === 'adb'
        ? apiUrl(`/api/devices/${encodeURIComponent(selectedDevice.id)}/adb-screen?t=${screenTick}`)
        : apiUrl(`/api/devices/${encodeURIComponent(selectedDevice.id)}/screen?t=${screenTick}`);

    return (
      <div className="devices">
        <div className="devices-detail-top">
          <button
            type="button"
            className="devices-action"
            onClick={() => {
              setStreaming(false);
              setSelectedId(null);
              setActionNote(null);
              setScreenError(null);
            }}
          >
            ← all devices
          </button>
          <DeviceAvatar device={selectedDevice} size={28} />
          <h1 className="devices-title" style={{ margin: 0 }}>{selectedDevice.name}</h1>
          <span className={cx('devices-pill', st.cls)}>{st.label}</span>
          {selectedDevice.tailscaleIp && (
            <span className="devices-fact-value" style={{ fontFamily: 'var(--mono)', fontSize: '12px' }}>
              {selectedDevice.tailscaleIp}
            </span>
          )}
          <span className="grow" />
          <div style={{ display: 'inline-flex', gap: '6px' }}>
            <button
              type="button"
              className={cx('devices-action', screenMode === 'adb' && 'is-active')}
              onClick={() => {
                setScreenMode('adb');
                setScreenLoaded(false);
                setScreenError(null);
                setScreenTick((n) => n + 1);
              }}
            >
              ADB mode
            </button>
            <button
              type="button"
              className={cx('devices-action', screenMode === 'ssh' && 'is-active')}
              disabled={!selectedDevice.sshUser}
              onClick={() => {
                setScreenMode('ssh');
                setScreenLoaded(false);
                setScreenError(null);
                setScreenTick((n) => n + 1);
              }}
            >
              SSH mode
            </button>
          </div>
        </div>

        <div className="devices-detail-grid">
          <section className="devices-detail-screen-card">
            <div className="devices-detail-bar">
              <strong>
                Live Screen ({screenMode.toUpperCase()}
                {screenMode === 'adb' && adbTransport ? ` · ${adbTransport}` : ''})
              </strong>
              <div style={{ display: 'inline-flex', gap: '6px', flexWrap: 'wrap' }}>
                {screenMode === 'adb' && streaming && (
                  <>
                    <button type="button" className="devices-action" onClick={() => void sendAdbInput(selectedDevice.id, 'input keyevent 4')}>back</button>
                    <button type="button" className="devices-action" onClick={() => void sendAdbInput(selectedDevice.id, 'input keyevent 3')}>home</button>
                    <button type="button" className="devices-action" onClick={() => void sendAdbInput(selectedDevice.id, 'input keyevent 187')}>recents</button>
                    <button type="button" className="devices-action" onClick={() => void sendAdbInput(selectedDevice.id, 'input keyevent 26')}>power</button>
                  </>
                )}
                <button
                  type="button"
                  className="devices-action"
                  disabled={screenMode === 'ssh' && (!selectedDevice.tailscaleIp || selectedDevice.online === false)}
                  onClick={() => {
                    clearFrameTimer();
                    setScreenLoaded(false);
                    setScreenError(null);
                    setScreenTick((n) => n + 1);
                    setStreaming((s) => !s);
                  }}
                >
                  {streaming ? 'stop stream' : 'start stream'}
                </button>
              </div>
            </div>

            {screenError ? (
              <Notice kind="bad" title="live screen unavailable" body={screenError} />
            ) : !streaming ? (
              <div className="devices-screen-idle">
                Press <strong>start stream</strong> to view and control {selectedDevice.name}.
              </div>
            ) : screenMode === 'adb' ? (
              <>
                {!screenLoaded && (
                  <div className="devices-screen-idle">
                    Starting real-time H.264 stream from {selectedDevice.name}…
                  </div>
                )}
                <canvas
                  ref={canvasRef}
                  className="devices-screen-img is-interactive"
                  style={screenLoaded ? undefined : { position: 'absolute', width: 1, height: 1, opacity: 0, pointerEvents: 'none' }}
                  onClick={(e) => {
                    const c = e.currentTarget;
                    if (!c.width || !c.height) return;
                    const rect = c.getBoundingClientRect();
                    const scale = Math.min(rect.width / c.width, rect.height / c.height);
                    const dispW = c.width * scale;
                    const dispH = c.height * scale;
                    const offX = (rect.width - dispW) / 2;
                    const offY = (rect.height - dispH) / 2;
                    const nx = (e.clientX - rect.left - offX) / dispW;
                    const ny = (e.clientY - rect.top - offY) / dispH;
                    if (nx >= 0 && ny >= 0 && nx <= 1 && ny <= 1) {
                      void sendAdbTap(selectedDevice.id, nx, ny);
                    }
                  }}
                />
              </>
            ) : (
              <>
                {!screenLoaded && (
                  <div className="devices-screen-idle">
                    Connecting over Tailnet and capturing first frame from {selectedDevice.name}…
                  </div>
                )}
                <img
                  src={screenUrl}
                  alt={`Live screen of ${selectedDevice.name}`}
                  className="devices-screen-img"
                  style={screenLoaded ? undefined : { position: 'absolute', width: 1, height: 1, opacity: 0, pointerEvents: 'none' }}
                  onLoad={() => {
                    setScreenLoaded(true);
                    clearFrameTimer();
                    if (active && streaming) {
                      frameTimerRef.current = window.setTimeout(() => setScreenTick((n) => n + 1), 300);
                    }
                  }}
                  onError={async () => {
                    clearFrameTimer();
                    try {
                      const base = apiUrl(`/api/devices/${encodeURIComponent(selectedDevice.id)}/screen`);
                      const tok = getSessionToken();
                      const r = await fetch(base, {
                        credentials: 'same-origin',
                        headers: tok ? { Authorization: `Bearer ${tok}` } : undefined,
                      });
                      const j = (await r.json().catch(() => null)) as { error?: string; fix?: string } | null;
                      setScreenError(j?.error ? `${j.error}${j.fix ? ` — ${j.fix}` : ''}` : `HTTP ${r.status}`);
                    } catch (e) {
                      setScreenError(e instanceof Error ? e.message : String(e));
                    }
                  }}
                />
              </>
            )}

            {screenMode === 'adb' && streaming && !screenError && (
              <form
                className="devices-adb-type"
                onSubmit={(e) => {
                  e.preventDefault();
                  const txt = textInput.trim();
                  if (!txt) return;
                  const escaped = txt.replace(/ /g, '%s').replace(/["'\\;&|<>()`$]/g, '');
                  void sendAdbInput(selectedDevice.id, `input text "${escaped}"`);
                  setTextInput('');
                }}
              >
                <input
                  type="text"
                  value={textInput}
                  onChange={(e) => setTextInput(e.target.value)}
                  placeholder="Type text to send to phone…"
                />
                <button type="submit" className="devices-action">send text</button>
              </form>
            )}
          </section>

          <aside className="devices-detail-side">
            <div className="devices-card">
              <div className="devices-card-top">
                <span className="devices-name">Device Info & Actions</span>
              </div>
              <div className="devices-facts">
                <span className="devices-fact">
                  <span className="devices-fact-label">tailnet ip</span>
                  <span className={cx('devices-fact-value', !selectedDevice.tailscaleIp && 'is-dim')}>
                    {selectedDevice.tailscaleIp ?? '--'}
                  </span>
                </span>
                <span className="devices-fact">
                  <span className="devices-fact-label">hostname</span>
                  <span className={cx('devices-fact-value', !selectedDevice.hostname && 'is-dim')}>
                    {selectedDevice.hostname ?? '--'}
                  </span>
                </span>
                <span className="devices-fact">
                  <span className="devices-fact-label">last seen</span>
                  <span className="devices-fact-value">
                    {selectedDevice.online === true ? 'online now' : (ago(selectedDevice.lastSeen) || 'offline')}
                  </span>
                </span>
              </div>

              {selectedDevice.sshCommand && (
                <div className="devices-ssh">
                  <code className="devices-ssh-cmd">{selectedDevice.sshCommand}</code>
                  <button
                    type="button"
                    className="devices-copy"
                    onClick={() => void copy(selectedDevice.sshCommand as string, selectedDevice.id)}
                  >
                    {copied === selectedDevice.id ? 'copied' : 'copy'}
                  </button>
                </div>
              )}

              <div className="devices-actions">
                <button
                  type="button"
                  className="devices-action"
                  disabled={busy !== null || !selectedDevice.tailscaleIp || !selectedDevice.sshUser}
                  onClick={() => void runAction('test-ssh', selectedDevice.id, () => testDeviceSsh(selectedDevice.id))}
                >
                  {busy === `test-ssh:${selectedDevice.id}` ? 'testing…' : 'test ssh'}
                </button>
                <button
                  type="button"
                  className="devices-action"
                  disabled={busy !== null || !selectedDevice.tailscaleIp || !selectedDevice.sshUser}
                  onClick={() =>
                    void runAction('capabilities', selectedDevice.id, () => probeDeviceCapabilities(selectedDevice.id))
                  }
                >
                  {busy === `capabilities:${selectedDevice.id}` ? 'probing…' : 'capabilities'}
                </button>
                <label className="devices-action" style={{ cursor: 'pointer' }}>
                  {busy === `avatar:${selectedDevice.id}` ? 'uploading…' : 'set image'}
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp,image/gif,image/x-icon"
                    style={{ display: 'none' }}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      e.target.value = '';
                      void onPickAvatar(selectedDevice.id, f);
                    }}
                  />
                </label>
                {selectedDevice.avatarUrl && (
                  <button
                    type="button"
                    className="devices-action"
                    disabled={busy !== null}
                    onClick={() => void onRemoveAvatar(selectedDevice.id)}
                  >
                    remove image
                  </button>
                )}
              </div>
            </div>

            {actionNote && actionNote.kind === 'bad' && (
              <Notice kind="bad" title={actionNote.title} body={actionNote.body} />
            )}
            {actionNote && actionNote.kind === 'good' && (
              <div className="devices-note is-good" role="status">
                <span className="devices-note-title">{actionNote.title}</span>
                {actionNote.body ? <p className="devices-note-body">{actionNote.body}</p> : null}
              </div>
            )}
          </aside>
        </div>
      </div>
    );
  }

  return (
    <div className="devices">
      <div className="devices-head">
        <div>
          <h1 className="devices-title">Devices</h1>
          <p className="devices-sub">
            {data.devices.length} device{data.devices.length === 1 ? '' : 's'} on tailnet {data.tailnet} --{' '}
            {data.tailnetUp
              ? `connected as ${data.tailnetSelfIp ?? 'no ip'} · click any device to manage`
              : 'service is NOT on the tailnet'}
          </p>
        </div>
      </div>

      {!data.tailnetUp && (
        <Notice kind="warn" title="the service is not on the tailnet" body={data.tailnetDetail} />
      )}

      {data.devices.length === 0 ? (
        <p className="devices-empty">
          no machines on the tailnet yet -- sign in to Tailscale with {data.tailnet} on a device and it appears here.
        </p>
      ) : (
        <ul className="devices-list">
          {data.devices.map((device) => {
            const st = statusOf(device);
            return (
              <li
                key={device.id}
                className="devices-card is-clickable"
                onClick={() => openDevice(device)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    openDevice(device);
                  }
                }}
              >
                <div className="devices-card-top">
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                    <DeviceAvatar device={device} size={24} />
                    <span className="devices-name">{device.name}</span>
                  </span>
                  <span className={cx('devices-pill', st.cls)}>{st.label}</span>
                </div>
                <div className="devices-facts">
                  <span className="devices-fact">
                    <span className="devices-fact-label">tailnet ip</span>
                    <span className={cx('devices-fact-value', !device.tailscaleIp && 'is-dim')}>
                      {device.tailscaleIp ?? '--'}
                    </span>
                  </span>
                  <span className="devices-fact">
                    <span className="devices-fact-label">last seen</span>
                    <span className={cx('devices-fact-value', !device.lastSeen && 'is-dim')}>
                      {device.online === true
                        ? 'online now'
                        : ago(device.lastSeen) || (device.online === false ? 'offline' : 'unknown')}
                    </span>
                  </span>
                </div>
                <div className="devices-card-foot">
                  <span className="dim" style={{ fontSize: '11.5px' }}>
                    {isAndroidDevice(device) ? 'Android · Wireless ADB' : 'SSH · Tailnet'}
                  </span>
                  <span className="devices-open-hint">manage →</span>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <div className="devices-connect">
        <h2 className="devices-connect-title">connect a new device</h2>
        <ol className="devices-steps">
          {data.connect.map((step, i) => (
            <li key={i} className="devices-step">
              <span className="devices-step-num">{i + 1}</span>
              <div>
                <span className="devices-step-title">{step.title}</span>
                <p className="devices-step-body">{step.body}</p>
              </div>
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}
