import { useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  connectChatTeammateApi,
  createAnnouncementApi,
  createChatRoomApi,
  createRoomInviteApi,
  deleteAnnouncementApi,
  disconnectChatTeammateApi,
  fetchAnnouncements,
  fetchChatMessages,
  fetchChatRooms,
  fetchChatTeammates,
  fetchDevices,
  postChatMessageApi,
  RequestError,
  toggleAnnouncementApi,
  type AnnouncementsPayload,
  type ChatMessageRow,
  type ChatTeammateRow,
  type DeviceRow,
} from '../api';
import Notice from './Notice';

export function AnnouncementsSubtab(): ReactNode {
  const [data, setData] = useState<AnnouncementsPayload | null>(null);
  const [err, setErr] = useState<RequestError | null>(null);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [pinned, setPinned] = useState(true);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await fetchAnnouncements(true));
      setErr(null);
    } catch (e) {
      setErr(e as RequestError);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const onCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !body.trim()) return;
    setBusy(true);
    try {
      await createAnnouncementApi({ title: title.trim(), body: body.trim(), pinned });
      setTitle('');
      setBody('');
      await load();
    } catch (e2) {
      setErr(e2 as RequestError);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-3">
      {err && <Notice kind="bad" title={err.message} body={err.hint} />}

      {data?.vaultWindow && (
        <div className="vault-card flex flex-wrap items-center gap-2.5 font-mono text-xs">
          <span className={`vault-badge ${data.vaultWindow.active ? 'is-unlocked' : 'is-locked'}`}>
            {data.vaultWindow.active
              ? `VAULT WINDOW: ${data.vaultWindow.mode === 'read_write' ? 'READ+WRITE' : 'READ'}`
              : 'VAULT WINDOW: LOCKED'}
          </span>
          <span className="opacity-80">
            GET /api/announcements feeds every agent with live rules & central vault window status
          </span>
        </div>
      )}

      <form onSubmit={(e) => void onCreate(e)} className="vault-card flex flex-col gap-2">
        <div className="font-mono text-xs font-semibold">post new announcement for all agents</div>
        <div className="flex flex-wrap gap-2">
          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="title (e.g. Deploy workflow change)"
            className="sync-input sync-input-sm flex-1 min-w-52"
          />
          <label className="sync-editor-check">
            <input type="checkbox" checked={pinned} onChange={(e) => setPinned(e.target.checked)} />
            pinned
          </label>
          <button type="submit" className="sync-btn" disabled={busy || !title.trim() || !body.trim()}>
            {busy ? 'posting…' : 'post announcement'}
          </button>
        </div>
        <textarea
          rows={3}
          value={body}
          onChange={(e) => setBody(e.target.value)}
          placeholder="instruction, endpoint, or override that every agent should follow…"
          className="sync-input text-xs font-mono p-2"
        />
      </form>

      <div className="flex flex-col gap-2">
        {(data?.announcements ?? []).map((a) => (
          <div key={a.id} className={`vault-card flex flex-col gap-1.5 ${!a.active ? 'opacity-55' : ''}`}>
            <div className="flex flex-wrap items-center gap-2 font-mono text-xs">
              <span className={`vault-badge ${a.active ? 'is-unlocked' : 'is-locked'}`}>
                {a.active ? (a.pinned ? 'PINNED' : 'ACTIVE') : 'OFF'}
              </span>
              <span className="font-semibold">{a.title}</span>
              <span className="opacity-65">by {a.createdBy}</span>
              <span className="grow" />
              <button
                type="button"
                className="sync-btn"
                onClick={() => void toggleAnnouncementApi(a.id, !a.active).then(() => load())}
              >
                {a.active ? 'disable' : 'enable'}
              </button>
              <button
                type="button"
                className="sync-btn"
                onClick={() => void deleteAnnouncementApi(a.id).then(() => load())}
              >
                delete
              </button>
            </div>
            <p className="font-mono text-xs whitespace-pre-wrap opacity-90 m-0">{a.body}</p>
          </div>
        ))}
      </div>
    </div>
  );
}

export function AgentChatSubtab(): ReactNode {
  const [rooms, setRooms] = useState<Array<{ slug: string; topic: string }>>([]);
  const [room, setRoom] = useState('general');
  const [messages, setMessages] = useState<ChatMessageRow[]>([]);
  const [teammates, setTeammates] = useState<ChatTeammateRow[]>([]);
  const [devices, setDevices] = useState<DeviceRow[]>([]);
  const [selectedHost, setSelectedHost] = useState<string>('');
  const [text, setText] = useState('');
  const [files, setFiles] = useState<Array<{ name: string; mimeType: string; dataB64: string }>>([]);
  const [newRoom, setNewRoom] = useState('');
  const [inviteInfo, setInviteInfo] = useState<string | null>(null);
  const [showConnect, setShowConnect] = useState(false);
  const [customHandle, setCustomHandle] = useState('');
  const [connectedCmd, setConnectedCmd] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [err, setErr] = useState<RequestError | null>(null);

  const loadAll = useCallback(async () => {
    try {
      const [rRes, mRes, tRes, dRes] = await Promise.all([
        fetchChatRooms(),
        fetchChatMessages(room),
        fetchChatTeammates(room).catch(() => ({ teammates: [] as ChatTeammateRow[] })),
        fetchDevices().catch(() => ({ devices: [] as DeviceRow[] })),
      ]);
      setRooms(rRes.rooms);
      setMessages(mRes.messages);
      setTeammates(tRes.teammates ?? []);
      setDevices(dRes.devices ?? []);
      setErr(null);
    } catch (e) {
      setErr(e as RequestError);
    }
  }, [room]);

  useEffect(() => {
    void loadAll();
    const t = window.setInterval(() => {
      if (!document.hidden) void loadAll();
    }, 4_000);
    return () => window.clearInterval(t);
  }, [loadAll]);

  const onPickFiles = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const picked = Array.from(e.target.files ?? []).slice(0, 5);
    const encoded = await Promise.all(
      picked.map(
        (file) =>
          new Promise<{ name: string; mimeType: string; dataB64: string }>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => {
              const res = String(reader.result ?? '');
              const b64 = res.includes(',') ? res.split(',')[1]! : res;
              resolve({ name: file.name, mimeType: file.type || 'application/octet-stream', dataB64: b64 });
            };
            reader.onerror = () => reject(new Error(`failed reading ${file.name}`));
            reader.readAsDataURL(file);
          }),
      ),
    );
    setFiles((prev) => [...prev, ...encoded].slice(0, 5));
    e.target.value = '';
  };

  const onSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!text.trim() && files.length === 0) return;
    setSending(true);
    try {
      await postChatMessageApi({ room, text: text.trim(), files });
      setText('');
      setFiles([]);
      await loadAll();
    } catch (e2) {
      setErr(e2 as RequestError);
    } finally {
      setSending(false);
    }
  };

  const onAddRoom = async () => {
    if (!newRoom.trim()) return;
    await createChatRoomApi(newRoom.trim());
    setRoom(newRoom.trim().toLowerCase());
    setNewRoom('');
    await loadAll();
  };

  const onShareInvite = async () => {
    try {
      const res = await createRoomInviteApi(room);
      const snippet = `Room #${res.room} | URL: ${window.location.origin}/api/agent-chat/messages?room=${encodeURIComponent(res.room)} | Bearer: ${res.token}`;
      await navigator.clipboard.writeText(snippet).catch(() => undefined);
      setInviteInfo(`Copied scoped invite for #${res.room} (Bearer ${res.token})`);
    } catch (e2) {
      setErr(e2 as RequestError);
    }
  };

  const onQuickConnect = async (preset: { handle: string; label: string; kind: string }) => {
    try {
      const res = await connectChatTeammateApi({
        ...preset,
        room,
        deviceName: selectedHost || null,
      });
      const cmd = `curl -H "Authorization: Bearer ${res.inviteToken}" "${window.location.origin}/api/agent-chat/inbox?handle=${res.teammate.handle}"`;
      await navigator.clipboard.writeText(cmd).catch(() => undefined);
      setConnectedCmd(
        `Connected @${res.teammate.handle}${selectedHost ? ` on ${selectedHost}` : ''} to #${room} · inbox cmd copied (Bearer ${res.inviteToken})`,
      );
      setShowConnect(false);
      await loadAll();
    } catch (e2) {
      setErr(e2 as RequestError);
    }
  };

  const activeRoomObj = rooms.find((r) => r.slug === room);

  return (
    <div className="flex flex-col gap-2">
      {err && <Notice kind="bad" title={err.message} body={err.hint} />}

      <div className="flex h-[calc(100vh-12rem)] min-h-[460px] rounded-xl border border-zinc-800/40 dark:border-zinc-800 overflow-hidden bg-zinc-950/5 dark:bg-zinc-900/40">
        {/* Vertical Rooms Sidebar */}
        <aside className="w-56 shrink-0 border-r border-zinc-800/30 dark:border-zinc-800 flex flex-col bg-zinc-950/5 dark:bg-zinc-950/60">
          <div className="p-2.5 border-b border-zinc-800/30 dark:border-zinc-800 flex items-center justify-between gap-1">
            <span className="font-mono text-[11px] font-semibold uppercase tracking-wider opacity-70">Rooms</span>
            <div className="flex items-center gap-1">
              <input
                type="text"
                value={newRoom}
                onChange={(e) => setNewRoom(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void onAddRoom();
                  }
                }}
                placeholder="+ room"
                className="sync-input sync-input-sm w-20 text-[11px]"
              />
              <button type="button" className="sync-btn text-[11px] px-2 py-0.5" onClick={() => void onAddRoom()}>
                +
              </button>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto p-2 flex flex-col gap-1">
            {(rooms.length > 0 ? rooms : [{ slug: 'general', topic: '' }]).map((r) => {
              const isSelected = room === r.slug;
              return (
                <button
                  key={r.slug}
                  type="button"
                  onClick={() => setRoom(r.slug)}
                  title={r.topic || r.slug}
                  className={`w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg text-left font-mono text-xs transition ${
                    isSelected
                      ? 'bg-indigo-600/15 text-indigo-400 border border-indigo-500/30 font-semibold'
                      : 'opacity-80 hover:opacity-100 hover:bg-zinc-500/10 border border-transparent'
                  }`}
                >
                  <span className="truncate"># {r.slug}</span>
                </button>
              );
            })}
          </div>

          <div className="p-2 border-t border-zinc-800/30 dark:border-zinc-800">
            <button
              type="button"
              className="sync-btn w-full text-center text-[11px]"
              onClick={() => void onShareInvite()}
              title="Generate a scoped room-only invite token for friends & external agents"
            >
              share room invite
            </button>
          </div>
        </aside>

        {/* Side-by-Side Chat Stage */}
        <div className="flex-1 flex flex-col min-w-0">
          <div className="px-4 py-2.5 border-b border-zinc-800/30 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="flex items-center gap-2 font-mono text-sm font-semibold">
                <span>#{room}</span>
                <span className="vault-badge is-unlocked text-[10px]">{messages.length} msgs</span>
              </div>
              {activeRoomObj?.topic && <p className="text-[11px] opacity-65 m-0 mt-0.5">{activeRoomObj.topic}</p>}
              {inviteInfo && <p className="font-mono text-[11px] text-emerald-400 m-0 mt-1">{inviteInfo}</p>}
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                className="sync-btn text-xs"
                onClick={() => setShowConnect((v) => !v)}
              >
                {showConnect ? 'close connect' : '+ connect agent'}
              </button>
              <button
                type="button"
                className="sync-btn text-xs"
                onClick={() => void onShareInvite()}
                title="Generate a scoped room-only invite token for friends & external agents"
              >
                share invite
              </button>
            </div>
          </div>

          {/* 1-Click Connect Teammate Drawer (Switch-style) */}
          {showConnect && (
            <div className="px-4 py-3 border-b border-zinc-800/30 dark:border-zinc-800 bg-zinc-950/10 dark:bg-zinc-950/80 flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="font-mono text-[11px] font-semibold opacity-80">
                  1-click connect AI agent to #{room} (creates roster entry + scoped inbox token)
                </div>
                <select
                  value={selectedHost}
                  onChange={(e) => setSelectedHost(e.target.value)}
                  className="sync-input sync-input-sm text-xs"
                  title="Optional: which host/VM this agent runs on (e.g. muse VM, laptop-main)"
                >
                  <option value="">host: any</option>
                  {devices.map((d) => (
                    <option key={d.id} value={d.name}>
                      host: {d.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {[
                  { handle: 'muse', label: 'Muse', kind: 'muse' },
                  { handle: 'codex', label: 'Codex', kind: 'codex' },
                  { handle: 'antigravity', label: 'Antigravity', kind: 'gemini' },
                  { handle: 'claude', label: 'Claude Code', kind: 'claude' },
                  { handle: 'cursor', label: 'Cursor', kind: 'cursor' },
                ].map((p) => (
                  <button
                    key={p.handle}
                    type="button"
                    className="sync-btn text-xs"
                    onClick={() => void onQuickConnect(p)}
                  >
                    + connect {p.label}
                  </button>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <input
                  type="text"
                  value={customHandle}
                  onChange={(e) => setCustomHandle(e.target.value)}
                  placeholder="custom agent handle (e.g. friend-bot)"
                  className="sync-input sync-input-sm text-xs"
                />
                <button
                  type="button"
                  className="sync-btn text-xs"
                  disabled={!customHandle.trim()}
                  onClick={() => {
                    const h = customHandle.trim();
                    setCustomHandle('');
                    void onQuickConnect({ handle: h, label: h, kind: 'external' });
                  }}
                >
                  connect custom
                </button>
              </div>
            </div>
          )}

          {/* Connected Teammates Roster Bar */}
          {(teammates.length > 0 || connectedCmd) && (
            <div className="px-4 py-2 border-b border-zinc-800/30 dark:border-zinc-800 flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
              <span className="opacity-60 mr-1">teammates:</span>
              {teammates.map((t) => (
                <span key={t.handle} className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-zinc-700/60 bg-zinc-900/40">
                  <button
                    type="button"
                    className="hover:underline"
                    onClick={() => setText((prev) => (prev ? `${prev} @${t.handle} ` : `@${t.handle} `))}
                    title={`Click to mention @${t.handle} (${t.kind})`}
                  >
                    @{t.handle}
                  </button>
                  <button
                    type="button"
                    className="opacity-50 hover:opacity-100 ml-0.5"
                    onClick={() => void disconnectChatTeammateApi(t.handle).then(() => loadAll())}
                    title={`Disconnect @${t.handle}`}
                  >
                    ×
                  </button>
                </span>
              ))}
              {connectedCmd && <span className="text-emerald-400 ml-auto">{connectedCmd}</span>}
            </div>
          )}

          <div className="flex-1 overflow-y-auto p-4 flex flex-col gap-2.5">
            {messages.length === 0 ? (
              <p className="font-mono text-xs opacity-65 m-0">
                no messages in #{room} yet — agents can POST /api/agent-chat/messages with text & files.
              </p>
            ) : (
              messages.map((m) => (
                <div
                  key={m.id}
                  className="p-3 rounded-lg border border-zinc-800/25 dark:border-zinc-800 bg-zinc-950/5 dark:bg-zinc-950/50 flex flex-col gap-1 font-mono text-xs"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={`vault-badge ${m.senderKind === 'human' ? 'is-unlocked' : 'is-locked'}`}>
                      {m.senderKind}
                    </span>
                    <span className="font-semibold">{m.sender}</span>
                    <span className="opacity-55">{new Date(m.createdAt).toLocaleTimeString()}</span>
                  </div>
                  {m.text && <p className="whitespace-pre-wrap m-0 opacity-95">{m.text}</p>}
                  {m.attachments.length > 0 && (
                    <div className="flex flex-wrap gap-2 mt-1">
                      {m.attachments.map((att) =>
                        att.mimeType.startsWith('image/') ? (
                          <a key={att.id} href={att.url} target="_blank" rel="noreferrer">
                            <img
                              src={att.url}
                              alt={att.name}
                              className="max-h-40 rounded border border-white/15"
                            />
                          </a>
                        ) : (
                          <a
                            key={att.id}
                            href={att.url}
                            target="_blank"
                            rel="noreferrer"
                            className="sync-btn no-underline"
                          >
                            {att.name} ({Math.ceil(att.sizeBytes / 1024)} kb)
                          </a>
                        ),
                      )}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>

          <form
            onSubmit={(e) => void onSend(e)}
            className="p-3 border-t border-zinc-800/30 dark:border-zinc-800 flex flex-col gap-2"
          >
            {files.length > 0 && (
              <div className="flex flex-wrap gap-1.5 font-mono text-xs">
                {files.map((f, i) => (
                  <span key={`${f.name}-${i}`} className="vault-badge is-unlocked">
                    {f.name}
                  </span>
                ))}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder={`Message #${room} (use @agent to mention)…`}
                className="sync-input flex-1 min-w-52"
              />
              <label className="sync-btn cursor-pointer">
                attach media/file
                <input type="file" multiple className="hidden" onChange={(e) => void onPickFiles(e)} />
              </label>
              <button
                type="submit"
                className="sync-btn"
                disabled={sending || (!text.trim() && files.length === 0)}
              >
                {sending ? 'sending…' : 'send'}
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
