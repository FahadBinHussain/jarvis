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
  fetchChatRunsApi,
  fetchChatTeammates,
  fetchDevices,
  postChatMessageApi,
  probeChatTeammateApi,
  RequestError,
  stopChatRunApi,
  toggleAnnouncementApi,
  type AddressingPolicy,
  type AgentRunRow,
  type AnnouncementsPayload,
  type ChatMessageRow,
  type ChatTeammateRow,
  type DeviceRow,
  type ProviderProbeResult,
  type TeammateTransport,
} from '../api';
import Notice from './Notice';
import { DeviceAvatar } from './DeviceAvatar';
import { renderSectionIcon } from './icons';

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

const PROVIDER_PRESETS: Array<{
  kind: string;
  label: string;
  defaultHandle: string;
  defaultTransport: TeammateTransport;
  badge: string;
}> = [
  { kind: 'muse', label: 'Muse', defaultHandle: 'muse', defaultTransport: 'mcp', badge: 'M' },
  { kind: 'codex', label: 'Codex', defaultHandle: 'codex', defaultTransport: 'ssh', badge: 'CX' },
  { kind: 'claude', label: 'Claude Code', defaultHandle: 'claude', defaultTransport: 'ssh', badge: 'CC' },
  { kind: 'antigravity', label: 'Antigravity', defaultHandle: 'antigravity', defaultTransport: 'mcp', badge: 'AG' },
  { kind: 'cursor', label: 'Cursor', defaultHandle: 'cursor', defaultTransport: 'mcp', badge: 'CU' },
  { kind: 'opencode', label: 'OpenCode', defaultHandle: 'opencode', defaultTransport: 'ssh', badge: 'OC' },
  { kind: 'custom', label: 'Custom / Friend', defaultHandle: 'friend-bot', defaultTransport: 'webhook', badge: 'EX' },
];

function renderHighlightedMentions(text: string): ReactNode {
  const parts = text.split(/(@[a-zA-Z0-9._-]+)/g);
  return parts.map((part, idx) =>
    part.startsWith('@') && part.length > 1 ? (
      <span
        key={idx}
        className="px-1 py-0.5 rounded bg-indigo-500/20 text-indigo-300 font-semibold"
      >
        {part}
      </span>
    ) : (
      <span key={idx}>{part}</span>
    ),
  );
}

export function AgentChatSubtab(): ReactNode {
  const [rooms, setRooms] = useState<Array<{ slug: string; topic: string }>>([]);
  const [room, setRoomState] = useState(() => {
    const m = /^\/agent-chat\/([a-z0-9._-]+)\/?$/i.exec(window.location.pathname);
    return m ? decodeURIComponent(m[1]!).toLowerCase() : 'general';
  });
  const setRoom = useCallback((nextRoom: string) => {
    const slug = nextRoom.trim().toLowerCase() || 'general';
    setRoomState(slug);
    if (window.location.pathname.startsWith('/agent-chat')) {
      const target = `/agent-chat/${encodeURIComponent(slug)}`;
      if (window.location.pathname !== target) {
        window.history.pushState(null, '', target);
      }
    }
  }, []);
  useEffect(() => {
    const onPop = () => {
      const m = /^\/agent-chat\/([a-z0-9._-]+)\/?$/i.exec(window.location.pathname);
      if (m) setRoomState(decodeURIComponent(m[1]!).toLowerCase());
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  const [messages, setMessages] = useState<ChatMessageRow[]>([]);
  const [teammates, setTeammates] = useState<ChatTeammateRow[]>([]);
  const [runs, setRuns] = useState<AgentRunRow[]>([]);
  const [devices, setDevices] = useState<DeviceRow[]>([]);
  const [text, setText] = useState('');
  const [files, setFiles] = useState<Array<{ name: string; mimeType: string; dataB64: string }>>([]);
  const [newRoom, setNewRoom] = useState('');
  const [inviteInfo, setInviteInfo] = useState<string | null>(null);
  const [showConnect, setShowConnect] = useState(false);

  // Switch-style New / Connect Agent form state
  const [providerKind, setProviderKind] = useState('opencode');
  const [agentHandle, setAgentHandle] = useState('opencode');
  const [agentLabel, setAgentLabel] = useState('OpenCode');
  const [transport, setTransport] = useState<TeammateTransport>('ssh');
  const [selectedHost, setSelectedHost] = useState<string>('laptop-main');
  const [endpointUrl, setEndpointUrl] = useState<string>('');
  const [agentRole, setAgentRole] = useState<string>('');
  const [addressingPolicy, setAddressingPolicy] = useState<AddressingPolicy>('open');
  const [probe, setProbe] = useState<ProviderProbeResult | null>(null);
  const [probing, setProbing] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [mcpConfigInfo, setMcpConfigInfo] = useState<string | null>(null);

  const [sending, setSending] = useState(false);
  const [err, setErr] = useState<RequestError | null>(null);

  const loadAll = useCallback(async () => {
    try {
      const [rRes, mRes, tRes, runsRes, dRes] = await Promise.all([
        fetchChatRooms(),
        fetchChatMessages(room),
        fetchChatTeammates(room).catch(() => ({ teammates: [] as ChatTeammateRow[] })),
        fetchChatRunsApi(room).catch(() => ({ runs: [] as AgentRunRow[] })),
        fetchDevices().catch(() => ({ devices: [] as DeviceRow[] })),
      ]);
      setRooms(rRes.rooms);
      setMessages(mRes.messages);
      setTeammates(tRes.teammates ?? []);
      setRuns(runsRes.runs ?? []);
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
    }, 3_000);
    return () => window.clearInterval(t);
  }, [loadAll]);

  const runProbe = useCallback(async (host: string, kind: string) => {
    if (!host) {
      setProbe(null);
      return;
    }
    setProbing(true);
    try {
      const res = await probeChatTeammateApi(host, kind);
      setProbe(res.probe);
    } catch {
      setProbe(null);
    } finally {
      setProbing(false);
    }
  }, []);

  useEffect(() => {
    if (showConnect && transport === 'ssh' && selectedHost) {
      void runProbe(selectedHost, providerKind);
    } else {
      setProbe(null);
    }
  }, [showConnect, transport, selectedHost, providerKind, runProbe]);

  const onSelectProvider = (p: (typeof PROVIDER_PRESETS)[number]) => {
    setProviderKind(p.kind);
    setAgentHandle(p.defaultHandle);
    setAgentLabel(p.label);
    setTransport(p.defaultTransport);
  };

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
      const mcpBlock = JSON.stringify(
        {
          mcpServers: {
            'jarvis-switch': {
              url: `${window.location.origin}/api/agent-chat/mcp`,
              headers: { Authorization: `Bearer ${res.token}` },
            },
          },
        },
        null,
        2,
      );
      await navigator.clipboard.writeText(mcpBlock).catch(() => undefined);
      setInviteInfo(`Copied MCP invite config for #${res.room} (Bearer ${res.token})`);
    } catch (e2) {
      setErr(e2 as RequestError);
    }
  };

  const onConnectSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!agentHandle.trim()) return;
    setConnecting(true);
    try {
      const res = await connectChatTeammateApi({
        handle: agentHandle.trim(),
        label: agentLabel.trim() || agentHandle.trim(),
        kind: providerKind,
        room,
        deviceName: transport === 'ssh' ? selectedHost || null : null,
        role: agentRole.trim(),
        transport,
        endpoint: transport === 'webhook' || (transport === 'ssh' && endpointUrl.trim()) ? endpointUrl.trim() : null,
        addressingPolicy,
        autoDispatch: transport !== 'manual',
      });
      if (transport === 'mcp') {
        const mcpSnippet = JSON.stringify(
          {
            mcpServers: {
              'jarvis-switch': {
                url: `${window.location.origin}/api/agent-chat/mcp`,
                headers: { Authorization: `Bearer ${res.inviteToken}` },
              },
            },
          },
          null,
          2,
        );
        await navigator.clipboard.writeText(mcpSnippet).catch(() => undefined);
        setMcpConfigInfo(mcpSnippet);
      } else {
        setMcpConfigInfo(null);
        setShowConnect(false);
      }
      await loadAll();
    } catch (e2) {
      setErr(e2 as RequestError);
    } finally {
      setConnecting(false);
    }
  };

  const activeRoomObj = rooms.find((r) => r.slug === room);
  const activeRuns = runs.filter((r) => r.state === 'running' || r.state === 'queued');

  // Mention autocomplete when composer ends with `@prefix`
  const mentionMatch = /(?:^|\s)@([a-zA-Z0-9._-]*)$/.exec(text);
  const mentionSuggestions = mentionMatch
    ? teammates.filter((t) => t.handle.startsWith(mentionMatch[1]!.toLowerCase()))
    : [];

  const applyMentionSuggestion = (handle: string) => {
    setText((prev) => prev.replace(/@([a-zA-Z0-9._-]*)$/, `@${handle} `));
  };

  return (
    <div className="flex flex-col gap-2">
      {err && <Notice kind="bad" title={err.message} body={err.hint} />}

      <div className="flex h-[calc(100vh-12rem)] min-h-[480px] rounded-xl border border-zinc-800/40 dark:border-zinc-800 overflow-hidden bg-zinc-950/5 dark:bg-zinc-900/40">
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
              title="Copy scoped Switch MCP config for friends or external agents"
            >
              share MCP invite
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
                {activeRuns.length > 0 && (
                  <span className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-400 text-[10px]">
                    {activeRuns.length} running
                  </span>
                )}
              </div>
              {activeRoomObj?.topic && <p className="text-[11px] opacity-65 m-0 mt-0.5">{activeRoomObj.topic}</p>}
              {inviteInfo && <p className="font-mono text-[11px] text-emerald-400 m-0 mt-1">{inviteInfo}</p>}
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                className="sync-btn text-xs"
                onClick={() => {
                  setMcpConfigInfo(null);
                  setShowConnect((v) => !v);
                }}
              >
                {showConnect ? 'close' : '+ add agent'}
              </button>
              <button
                type="button"
                className="sync-btn text-xs"
                onClick={() => void onShareInvite()}
                title="Copy scoped MCP config for friends & external agents"
              >
                invite
              </button>
            </div>
          </div>

          {/* Switch-style Add / Connect Agent Dialog */}
          {showConnect && (
            <form
              onSubmit={(e) => void onConnectSubmit(e)}
              className="px-4 py-3 border-b border-zinc-800/30 dark:border-zinc-800 bg-zinc-950/15 dark:bg-zinc-950/85 flex flex-col gap-2.5"
            >
              <div className="flex items-center justify-between">
                <span className="font-mono text-xs font-semibold">Connect AI Teammate to #{room}</span>
                <span className="font-mono text-[11px] opacity-60">@mention triggers auto-dispatch</span>
              </div>

              <div className="flex flex-wrap gap-1.5">
                {PROVIDER_PRESETS.map((p) => (
                  <button
                    key={p.kind}
                    type="button"
                    onClick={() => onSelectProvider(p)}
                    className={`px-2.5 py-1 rounded-md font-mono text-xs border transition ${
                      providerKind === p.kind
                        ? 'border-indigo-500 bg-indigo-500/20 text-indigo-300 font-semibold'
                        : 'border-zinc-700/60 hover:bg-zinc-800/50 opacity-80'
                    }`}
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <span className="inline-flex w-4 h-4 items-center justify-center">{renderSectionIcon(p.kind)}</span>
                      <span>{p.label}</span>
                    </span>
                  </button>
                ))}
              </div>

              <div className="grid grid-cols-1 md:grid-cols-4 gap-2 font-mono text-xs">
                <input
                  type="text"
                  value={agentHandle}
                  onChange={(e) => setAgentHandle(e.target.value)}
                  placeholder="@handle (e.g. opencode)"
                  className="sync-input sync-input-sm"
                  required
                />
                <select
                  value={transport}
                  onChange={(e) => setTransport(e.target.value as TeammateTransport)}
                  className="sync-input sync-input-sm"
                >
                  <option value="ssh">Run via Tailnet SSH CLI</option>
                  <option value="mcp">Connect via Switch MCP</option>
                  <option value="webhook">External Webhook URL</option>
                  <option value="manual">Manual / Inbox Only</option>
                </select>
                {transport === 'ssh' ? (
                  <select
                    value={selectedHost}
                    onChange={(e) => setSelectedHost(e.target.value)}
                    className="sync-input sync-input-sm"
                  >
                    <option value="">select machine...</option>
                    {devices.map((d) => (
                      <option key={d.id} value={d.name}>
                        {d.name} ({d.online ? 'online' : 'offline'})
                      </option>
                    ))}
                  </select>
                ) : transport === 'webhook' ? (
                  <input
                    type="url"
                    value={endpointUrl}
                    onChange={(e) => setEndpointUrl(e.target.value)}
                    placeholder="https://agent-webhook/turn"
                    className="sync-input sync-input-sm"
                    required
                  />
                ) : (
                  <select
                    value={addressingPolicy}
                    onChange={(e) => setAddressingPolicy(e.target.value as AddressingPolicy)}
                    className="sync-input sync-input-sm"
                  >
                    <option value="open">Addressing: Anyone in room</option>
                    <option value="owner_only">Addressing: Owner & agents</option>
                    <option value="humans_only">Addressing: Humans only</option>
                  </select>
                )}
                <button type="submit" className="sync-btn" disabled={connecting || !agentHandle.trim()}>
                  {connecting ? 'connecting...' : `connect @${agentHandle || 'agent'}`}
                </button>
              </div>

              <input
                type="text"
                value={agentRole}
                onChange={(e) => setAgentRole(e.target.value)}
                placeholder="Role / instructions (optional, e.g. 'You triage backend bugs and @mention @codex for fixes')"
                className="sync-input sync-input-sm font-mono text-xs"
              />

              {transport === 'ssh' && (
                <div className="font-mono text-[11px] flex items-center gap-2">
                  {probing ? (
                    <span className="opacity-70">Probing {providerKind} on {selectedHost}...</span>
                  ) : probe ? (
                    <span className={probe.ready ? 'text-emerald-400' : 'text-rose-400'}>
                      {probe.ready ? '✓ ' : '✗ '}
                      {probe.detail}
                    </span>
                  ) : null}
                </div>
              )}

              {mcpConfigInfo && (
                <div className="p-2.5 rounded border border-emerald-500/30 bg-emerald-950/20 font-mono text-[11px]">
                  <div className="text-emerald-400 font-semibold mb-1">
                    Connected! Paste this MCP config into Muse / Antigravity / Cursor / Claude (copied to clipboard):
                  </div>
                  <pre className="m-0 whitespace-pre-wrap opacity-90">{mcpConfigInfo}</pre>
                </div>
              )}
            </form>
          )}

          {/* Connected Teammates Roster Bar */}
          {teammates.length > 0 && (
            <div className="px-4 py-2 border-b border-zinc-800/30 dark:border-zinc-800 flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
              <span className="opacity-60 mr-1">roster:</span>
              {teammates.map((t) => {
                const dotClass =
                  t.status === 'thinking'
                    ? 'bg-amber-400 animate-pulse'
                    : t.status === 'error'
                      ? 'bg-rose-500'
                      : t.status === 'online'
                        ? 'bg-emerald-400'
                        : 'bg-zinc-500';
                return (
                  <span
                    key={t.handle}
                    title={t.readyDetail || `${t.kind} via ${t.transport}${t.deviceName ? ` @ ${t.deviceName}` : ''}`}
                    className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border border-zinc-700/60 bg-zinc-900/40"
                  >
                    <span className={`w-1.5 h-1.5 rounded-full ${dotClass}`} />
                    <button
                      type="button"
                      className="hover:underline"
                      onClick={() => setText((prev) => (prev ? `${prev} @${t.handle} ` : `@${t.handle} `))}
                    >
                      @{t.handle}
                    </button>
                    <span className="opacity-50 text-[10px] inline-flex items-center gap-1">
                      {t.deviceName && <DeviceAvatar name={t.deviceName} devices={devices} size={12} />}
                      {t.transport}
                      {t.deviceName ? `:${t.deviceName}` : ''}
                    </span>
                    <button
                      type="button"
                      className="opacity-50 hover:opacity-100 ml-0.5"
                      onClick={() => void disconnectChatTeammateApi(t.handle).then(() => loadAll())}
                      title={`Disconnect @${t.handle}`}
                    >
                      ×
                    </button>
                  </span>
                );
              })}
            </div>
          )}

          {/* Live Active Runs Banner */}
          {activeRuns.length > 0 && (
            <div className="px-4 py-1.5 border-b border-amber-500/20 bg-amber-500/10 flex flex-wrap items-center gap-2 font-mono text-[11px] text-amber-300">
              {activeRuns.map((run) => (
                <span key={run.id} className="inline-flex items-center gap-2">
                  <span>
                    @{run.agentHandle} is {run.state}
                    {run.deviceName ? ` on ${run.deviceName}` : ''} ({run.transport})...
                  </span>
                  <button
                    type="button"
                    className="underline hover:text-white"
                    onClick={() => void stopChatRunApi(run.id).then(() => loadAll())}
                  >
                    stop
                  </button>
                </span>
              ))}
            </div>
          )}

          {/* Message Timeline */}
          <div className="flex-1 overflow-y-auto p-4 flex flex-col gap-2.5">
            {messages.length === 0 ? (
              <p className="font-mono text-xs opacity-65 m-0">
                no messages in #{room} yet — click <strong>+ add agent</strong> to connect an AI teammate, then @mention it.
              </p>
            ) : (
              messages.map((m) => (
                <div
                  key={m.id}
                  className={`p-3 rounded-lg border flex flex-col gap-1 font-mono text-xs ${
                    m.senderKind === 'system'
                      ? 'border-zinc-800/40 bg-zinc-900/30 opacity-80'
                      : 'border-zinc-800/25 dark:border-zinc-800 bg-zinc-950/5 dark:bg-zinc-950/50'
                  }`}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={`vault-badge ${m.senderKind === 'human' ? 'is-unlocked' : 'is-locked'}`}>
                      {m.senderKind}
                    </span>
                    <span className="font-semibold">{m.sender}</span>
                    <span className="opacity-55">{new Date(m.createdAt).toLocaleTimeString()}</span>
                  </div>
                  {m.text && <p className="whitespace-pre-wrap m-0 opacity-95">{renderHighlightedMentions(m.text)}</p>}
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

          {/* Composer + @mention autocomplete */}
          <form
            onSubmit={(e) => void onSend(e)}
            className="relative p-3 border-t border-zinc-800/30 dark:border-zinc-800 flex flex-col gap-2"
          >
            {mentionSuggestions.length > 0 && (
              <div className="flex flex-wrap gap-1 font-mono text-xs">
                {mentionSuggestions.map((t) => (
                  <button
                    key={t.handle}
                    type="button"
                    onClick={() => applyMentionSuggestion(t.handle)}
                    className="px-2 py-0.5 rounded bg-indigo-600/20 border border-indigo-500/40 text-indigo-300 hover:bg-indigo-600/30"
                  >
                    @{t.handle} ({t.kind})
                  </button>
                ))}
              </div>
            )}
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
                placeholder={`Message #${room} (type @ to mention an agent)...`}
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
