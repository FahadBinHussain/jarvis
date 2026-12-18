import { useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  createAnnouncementApi,
  createChatRoomApi,
  createRoomInviteApi,
  deleteAnnouncementApi,
  fetchAnnouncements,
  fetchChatMessages,
  fetchChatRooms,
  postChatMessageApi,
  RequestError,
  toggleAnnouncementApi,
  type AnnouncementsPayload,
  type ChatMessageRow,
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
  const [text, setText] = useState('');
  const [files, setFiles] = useState<Array<{ name: string; mimeType: string; dataB64: string }>>([]);
  const [newRoom, setNewRoom] = useState('');
  const [inviteInfo, setInviteInfo] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [err, setErr] = useState<RequestError | null>(null);

  const loadAll = useCallback(async () => {
    try {
      const [rRes, mRes] = await Promise.all([fetchChatRooms(), fetchChatMessages(room)]);
      setRooms(rRes.rooms);
      setMessages(mRes.messages);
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

  return (
    <div className="flex flex-col gap-3">
      {err && <Notice kind="bad" title={err.message} body={err.hint} />}

      <div className="flex flex-wrap items-center gap-2">
        {(rooms.length > 0 ? rooms : [{ slug: 'general', topic: '' }]).map((r) => (
          <button
            key={r.slug}
            type="button"
            className={`sync-subtab ${room === r.slug ? 'is-active' : ''}`}
            onClick={() => setRoom(r.slug)}
            title={r.topic || r.slug}
          >
            #{r.slug}
          </button>
        ))}
        <div className="flex items-center gap-1 ml-auto">
          <input
            type="text"
            value={newRoom}
            onChange={(e) => setNewRoom(e.target.value)}
            placeholder="+ room"
            className="sync-input sync-input-sm w-28"
          />
          <button type="button" className="sync-btn" onClick={() => void onAddRoom()}>
            create
          </button>
          <button
            type="button"
            className="sync-btn"
            onClick={() => void onShareInvite()}
            title="Generate a scoped room-only invite token for friends & external agents"
          >
            share invite
          </button>
        </div>
      </div>

      {inviteInfo && <p className="font-mono text-xs m-0 opacity-85">{inviteInfo}</p>}

      <div className="vault-card flex flex-col gap-2 max-h-96 overflow-auto">
        {messages.length === 0 ? (
          <p className="font-mono text-xs opacity-65 m-0">
            no messages in #{room} yet — agents can POST /api/agent-chat/messages with text & files.
          </p>
        ) : (
          messages.map((m) => (
            <div key={m.id} className="flex flex-col gap-1 pb-2 border-b border-white/5 font-mono text-xs">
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

      <form onSubmit={(e) => void onSend(e)} className="vault-card flex flex-col gap-2">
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
            placeholder={`message #${room} (use @agent to mention)…`}
            className="sync-input flex-1 min-w-60"
          />
          <label className="sync-btn cursor-pointer">
            attach media/file
            <input type="file" multiple className="hidden" onChange={(e) => void onPickFiles(e)} />
          </label>
          <button type="submit" className="sync-btn" disabled={sending || (!text.trim() && files.length === 0)}>
            {sending ? 'sending…' : 'send'}
          </button>
        </div>
      </form>
    </div>
  );
}
