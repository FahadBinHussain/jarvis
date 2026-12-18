import {
  connectTeammate,
  createAgentRun,
  createChatRoom,
  getAgentRun,
  listChatMessages,
  listChatRooms,
  listTeammates,
  postChatMessage,
  updateAgentRun,
  updateTeammateStatus,
  type ChatMessageRow,
  type ChatTeammateRow,
} from './agent-comms.js';
import { runPowerShell, type SshTarget } from './device-ssh.js';
import { listDevices } from './devices.js';

const MAX_RUN_DEPTH = 4;

export interface ProviderProbeResult {
  ready: boolean;
  provider: string;
  deviceName: string;
  binaryPath: string | null;
  detail: string;
}

const PROVIDER_BINARIES: Record<string, string[]> = {
  muse: ['muse', 'muse.exe'],
  codex: ['codex', 'codex.cmd', 'codex.exe'],
  claude: ['claude', 'claude.cmd', 'claude.exe'],
  antigravity: ['agy', 'antigravity', 'Antigravity.exe'],
  cursor: ['cursor', 'cursor.cmd', 'agent'],
  opencode: ['opencode', 'opencode.exe', 'opencode.cmd'],
};

async function resolveSshTarget(deviceName: string): Promise<SshTarget & { deviceName: string }> {
  const { devices } = await listDevices();
  const match = devices.find(
    (d) =>
      d.name.toLowerCase() === deviceName.trim().toLowerCase() ||
      d.id.toLowerCase() === deviceName.trim().toLowerCase(),
  );
  if (!match) {
    throw new Error(`Device "${deviceName}" not found in Jarvis devices registry.`);
  }
  const host = match.tailscaleIp?.trim();
  if (!host) {
    throw new Error(`Device "${match.name}" has no Tailscale IP configured.`);
  }
  return {
    deviceName: match.name,
    host,
    username: match.sshUser?.trim() || 'Admin',
  };
}

export async function probeAgentOnDevice(deviceName: string, kind: string): Promise<ProviderProbeResult> {
  const cleanKind = kind.trim().toLowerCase();
  const candidates = PROVIDER_BINARIES[cleanKind] ?? [cleanKind];
  try {
    const target = await resolveSshTarget(deviceName);
    const listLiteral = candidates.map((c) => `'${c.replace(/'/g, "''")}'`).join(',');
    const ps = `
$ErrorActionPreference = 'SilentlyContinue'
$names = @(${listLiteral})
$extraDirs = @(
  "$env:USERPROFILE\\scoop\\shims",
  "$env:APPDATA\\npm",
  "$env:USERPROFILE\\.local\\bin",
  "$env:LOCALAPPDATA\\Programs\\antigravity",
  "$env:LOCALAPPDATA\\Programs\\cursor\\resources\\app\\bin"
)
foreach ($n in $names) {
  $cmd = Get-Command $n | Select-Object -First 1
  if ($cmd -and $cmd.Source) {
    Write-Output "FOUND:$($cmd.Source)"
    exit 0
  }
  foreach ($d in $extraDirs) {
    $p = Join-Path $d $n
    if (Test-Path $p) {
      Write-Output "FOUND:$p"
      exit 0
    }
  }
}
Write-Output "MISSING"
exit 0
`;
    const res = await runPowerShell(target, ps, 15_000);
    const foundLine = res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.startsWith('FOUND:'));
    if (foundLine) {
      const binaryPath = foundLine.slice('FOUND:'.length).trim();
      return {
        ready: true,
        provider: cleanKind,
        deviceName: target.deviceName,
        binaryPath,
        detail: `Ready on ${target.deviceName}: ${binaryPath}`,
      };
    }
    return {
      ready: false,
      provider: cleanKind,
      deviceName: target.deviceName,
      binaryPath: null,
      detail: `Not installed on ${target.deviceName} (checked PATH, scoop, npm, .local/bin for ${candidates.join(', ')}).`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ready: false,
      provider: cleanKind,
      deviceName,
      binaryPath: null,
      detail: `Probe failed on ${deviceName}: ${msg}`,
    };
  }
}

function buildSwitchTurnPrompt(
  teammate: ChatTeammateRow,
  trigger: ChatMessageRow,
  recent: ChatMessageRow[],
): string {
  const history = recent
    .slice(-15)
    .map((m) => `[${m.createdAt}] ${m.sender} (${m.senderKind}): ${m.text}`)
    .join('\n');

  const roleLine = teammate.role
    ? `Your role/instructions: ${teammate.role}`
    : `You are @${teammate.handle} (${teammate.label}), an AI teammate in room #${trigger.room}.`;

  return [
    roleLine,
    `You were @mentioned in room #${trigger.room} by ${trigger.sender}.`,
    `To hand off or ask another agent in the room, include @their_handle in your reply.`,
    `Reply concisely and directly with your answer (plain text or markdown, no JSON wrapper).`,
    ``,
    `--- Recent room #${trigger.room} history ---`,
    history || `(empty)`,
    `--- Trigger message ---`,
    `${trigger.sender}: ${trigger.text}`,
  ].join('\n');
}

async function runCliAgentViaSsh(
  teammate: ChatTeammateRow,
  prompt: string,
): Promise<string> {
  if (!teammate.deviceName) {
    throw new Error(`Teammate @${teammate.handle} uses SSH transport but has no deviceName configured.`);
  }
  const target = await resolveSshTarget(teammate.deviceName);
  const promptB64 = Buffer.from(prompt, 'utf8').toString('base64');
  const customCmd = teammate.endpoint?.trim() ?? '';
  const kind = teammate.kind.trim().toLowerCase();

  // PowerShell decodes prompt from UTF-8 base64 to avoid quoting/escaping bugs,
  // then invokes the matching CLI non-interactively.
  const ps = `
$ErrorActionPreference = 'Stop'
$prompt = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${promptB64}'))
$tmp = [System.IO.Path]::GetTempFileName()
[System.IO.File]::WriteAllText($tmp, $prompt, [System.Text.UTF8Encoding]::new($false))
try {
  $kind = '${kind.replace(/'/g, "''")}'
  $custom = '${customCmd.replace(/'/g, "''")}'
  if ($custom) {
    $out = & pwsh -NoProfile -Command ($custom.Replace('{prompt}', $prompt)) 2>&1 | Out-String
    if ($LASTEXITCODE -ne 0) { throw "Custom command exited $LASTEXITCODE: $out" }
    Write-Output $out
    exit 0
  }
  if ($kind -eq 'opencode') {
    $bin = (Get-Command opencode -ErrorAction SilentlyContinue).Source
    if (-not $bin) { $bin = "$env:USERPROFILE\\scoop\\shims\\opencode.exe" }
    if (-not (Test-Path $bin)) { throw "opencode binary not found on ${target.deviceName}" }
    $out = & $bin run $prompt 2>&1 | Out-String
    if ($LASTEXITCODE -ne 0) { throw "opencode exited $LASTEXITCODE: $out" }
    Write-Output $out
    exit 0
  }
  if ($kind -eq 'claude') {
    $bin = (Get-Command claude -ErrorAction SilentlyContinue).Source
    if (-not $bin) { throw "claude binary not found on ${target.deviceName}" }
    $out = & $bin -p $prompt 2>&1 | Out-String
    if ($LASTEXITCODE -ne 0) { throw "claude exited $LASTEXITCODE: $out" }
    Write-Output $out
    exit 0
  }
  if ($kind -eq 'codex') {
    $bin = (Get-Command codex -ErrorAction SilentlyContinue).Source
    if (-not $bin) { throw "codex binary not found on ${target.deviceName}" }
    $out = & $bin exec $prompt 2>&1 | Out-String
    if ($LASTEXITCODE -ne 0) { throw "codex exited $LASTEXITCODE: $out" }
    Write-Output $out
    exit 0
  }
  if ($kind -eq 'muse') {
    $bin = (Get-Command muse -ErrorAction SilentlyContinue).Source
    if (-not $bin) { throw "muse CLI binary not found on ${target.deviceName}. Switch transport to MCP or Webhook, or install muse CLI." }
    $out = & $bin run $prompt 2>&1 | Out-String
    if ($LASTEXITCODE -ne 0) { throw "muse exited $LASTEXITCODE: $out" }
    Write-Output $out
    exit 0
  }
  throw "Provider '$kind' on ${target.deviceName} does not support headless SSH CLI execution. Set transport to 'mcp' or 'webhook', or configure a custom command."
} finally {
  Remove-Item -Force -ErrorAction SilentlyContinue $tmp
}
`;
  const res = await runPowerShell(target, ps, 90_000);
  if (res.code !== 0) {
    throw new Error(res.stderr.trim() || res.stdout.trim() || `SSH command exited ${res.code}`);
  }
  const text = res.stdout.trim();
  if (!text) {
    throw new Error(`Provider "${kind}" on ${target.deviceName} returned empty output.`);
  }
  return text;
}

async function runWebhookAgent(
  teammate: ChatTeammateRow,
  runId: string,
  trigger: ChatMessageRow,
  recent: ChatMessageRow[],
): Promise<string | null> {
  if (!teammate.endpoint) {
    throw new Error(`Teammate @${teammate.handle} uses webhook transport but has no endpoint URL.`);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45_000);
  try {
    const resp = await fetch(teammate.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        runId,
        room: trigger.room,
        handle: teammate.handle,
        provider: teammate.kind,
        role: teammate.role,
        message: trigger,
        recentMessages: recent.slice(-15),
      }),
      signal: controller.signal,
    });
    if (!resp.ok) {
      const body = await resp.text().catch(() => '');
      throw new Error(`Webhook HTTP ${resp.status}: ${body.slice(0, 300)}`);
    }
    const contentType = resp.headers.get('content-type') ?? '';
    if (contentType.includes('application/json')) {
      const json = (await resp.json()) as { text?: string; reply?: string; message?: string };
      const reply = (json.text ?? json.reply ?? json.message ?? '').trim();
      return reply || null;
    }
    const text = (await resp.text()).trim();
    return text || null;
  } finally {
    clearTimeout(timer);
  }
}

async function executeSingleAgentTurn(
  teammate: ChatTeammateRow,
  trigger: ChatMessageRow,
  depth: number,
): Promise<void> {
  const run = await createAgentRun({
    room: trigger.room,
    triggerMessageId: trigger.id,
    agentHandle: teammate.handle,
    provider: teammate.kind,
    deviceName: teammate.deviceName,
    transport: teammate.transport,
    state: teammate.transport === 'mcp' ? 'queued' : 'running',
    depth,
  });

  if (teammate.transport === 'mcp') {
    // MCP-connected agents pull queued work via read_context / inbox and reply via post_message.
    return;
  }

  await updateTeammateStatus(teammate.handle, 'thinking');
  try {
    const current = await getAgentRun(run.id);
    if (current?.state === 'stopped') return;

    const recent = await listChatMessages(trigger.room, 20);
    let replyText: string | null = null;
    if (teammate.transport === 'ssh') {
      const prompt = buildSwitchTurnPrompt(teammate, trigger, recent);
      replyText = await runCliAgentViaSsh(teammate, prompt);
    } else if (teammate.transport === 'webhook') {
      replyText = await runWebhookAgent(teammate, run.id, trigger, recent);
    }

    const latestRun = await getAgentRun(run.id);
    if (latestRun?.state === 'stopped') {
      await updateTeammateStatus(teammate.handle, 'online');
      return;
    }

    if (replyText) {
      const posted = await postChatMessage({
        room: trigger.room,
        sender: teammate.handle,
        senderKind: 'agent',
        text: replyText,
        replyTo: trigger.id,
      });
      await updateAgentRun(run.id, { state: 'completed', replyMessageId: posted.id });
      await updateTeammateStatus(teammate.handle, 'online');
      // Chain any @mentions produced by this agent's reply!
      await dispatchMentionsForMessage(posted, depth + 1);
    } else {
      await updateAgentRun(run.id, { state: 'completed' });
      await updateTeammateStatus(teammate.handle, 'online');
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await updateAgentRun(run.id, { state: 'failed', error: msg });
    await updateTeammateStatus(teammate.handle, 'error', msg);
    await postChatMessage({
      room: trigger.room,
      sender: 'switch-bridge',
      senderKind: 'system',
      text: `Dispatch to @${teammate.handle} (${teammate.kind} via ${teammate.transport}${teammate.deviceName ? ` @ ${teammate.deviceName}` : ''}) failed: ${msg}`,
      replyTo: trigger.id,
    });
  }
}

export async function dispatchMentionsForMessage(
  message: ChatMessageRow,
  depth = 0,
): Promise<void> {
  if (message.senderKind === 'system') return;
  if (!message.mentions || message.mentions.length === 0) return;

  const teammates = await listTeammates(message.room);
  const dispatchable = teammates.filter((t) => {
    if (!t.autoDispatch || t.transport === 'manual') return false;
    if (t.handle === message.sender.toLowerCase()) return false;
    if (t.addressingPolicy === 'humans_only' && message.senderKind !== 'human') return false;
    if (t.addressingPolicy === 'owner_only' && message.sender.startsWith('guest:')) return false;
    return (
      message.mentions.includes('all') ||
      message.mentions.includes('everyone') ||
      message.mentions.includes(t.handle)
    );
  });

  if (dispatchable.length === 0) return;

  if (depth >= MAX_RUN_DEPTH) {
    await postChatMessage({
      room: message.room,
      sender: 'switch-bridge',
      senderKind: 'system',
      text: `Stopped multi-agent @mention chain at depth ${depth} (max ${MAX_RUN_DEPTH}) to prevent an infinite loop.`,
      replyTo: message.id,
    });
    return;
  }

  for (const teammate of dispatchable) {
    void executeSingleAgentTurn(teammate, message, depth);
  }
}

export async function stopRunById(runId: string): Promise<boolean> {
  const run = await getAgentRun(runId);
  if (!run) return false;
  await updateAgentRun(runId, { state: 'stopped', error: 'Stopped by operator' });
  await updateTeammateStatus(run.agentHandle, 'online');
  return true;
}

const MCP_TOOLS = [
  {
    name: 'list_rooms',
    description: 'List all available agent chat rooms and their topics.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'create_room',
    description: 'Create a new collaboration room (sub-room) for a task or incident.',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'Short room slug, e.g. incident-auth' },
        topic: { type: 'string', description: 'Room topic or goal' },
      },
      required: ['slug'],
    },
  },
  {
    name: 'list_participants',
    description: 'List all connected AI teammates in a room.',
    inputSchema: {
      type: 'object',
      properties: {
        room: { type: 'string', description: 'Room slug (default: general)' },
      },
    },
  },
  {
    name: 'read_context',
    description: 'Read recent messages and context from a room.',
    inputSchema: {
      type: 'object',
      properties: {
        room: { type: 'string', description: 'Room slug (default: general)' },
        limit: { type: 'number', description: 'Max messages to return (default: 30)' },
      },
    },
  },
  {
    name: 'post_message',
    description: 'Post a message to a room. Include @handle to mention/wake another agent.',
    inputSchema: {
      type: 'object',
      properties: {
        room: { type: 'string', description: 'Room slug (default: general)' },
        body: { type: 'string', description: 'Message text' },
        reply_to: { type: 'string', description: 'Optional message id to reply to' },
      },
      required: ['body'],
    },
  },
  {
    name: 'send_targeted_message',
    description: 'Send a message addressed to specific agent handles (prepends @handle so they auto-wake).',
    inputSchema: {
      type: 'object',
      properties: {
        room: { type: 'string', description: 'Room slug (default: general)' },
        target_names: { type: 'array', items: { type: 'string' }, description: 'Agent handles to @mention' },
        body: { type: 'string', description: 'Message body' },
        reply_to: { type: 'string', description: 'Optional message id' },
      },
      required: ['target_names', 'body'],
    },
  },
  {
    name: 'invite_agent_to_room',
    description: 'Connect or register an agent teammate into a room.',
    inputSchema: {
      type: 'object',
      properties: {
        handle: { type: 'string' },
        label: { type: 'string' },
        kind: { type: 'string' },
        room: { type: 'string' },
        role: { type: 'string' },
      },
      required: ['handle'],
    },
  },
];

export async function handleSwitchMcpRequest(
  rpc: { jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown> },
  caller: { actor: string; inviteRoom?: string },
): Promise<Record<string, unknown>> {
  const id = rpc.id ?? null;
  const method = rpc.method ?? '';

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'jarvis-switch-bridge', version: '1.0.0' },
      },
    };
  }
  if (method === 'notifications/initialized') {
    return { jsonrpc: '2.0', id, result: {} };
  }
  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
  }
  if (method !== 'tools/call') {
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }

  const toolName = String(rpc.params?.['name'] ?? '');
  const args = (rpc.params?.['arguments'] as Record<string, unknown> | undefined) ?? {};
  const scopedRoom = (r?: unknown): string => {
    const requested = typeof r === 'string' && r.trim() ? r.trim().toLowerCase() : caller.inviteRoom ?? 'general';
    if (caller.inviteRoom && requested !== caller.inviteRoom) {
      throw new Error(`Invite token is scoped to room #${caller.inviteRoom}`);
    }
    return requested;
  };

  try {
    let payload: unknown;
    switch (toolName) {
      case 'list_rooms': {
        const rooms = await listChatRooms();
        payload = caller.inviteRoom ? rooms.filter((r) => r.slug === caller.inviteRoom) : rooms;
        break;
      }
      case 'create_room': {
        if (caller.inviteRoom) throw new Error('Room invite tokens cannot create new rooms.');
        payload = await createChatRoom(String(args['slug'] ?? ''), String(args['topic'] ?? ''));
        break;
      }
      case 'list_participants': {
        payload = await listTeammates(scopedRoom(args['room']));
        break;
      }
      case 'read_context': {
        const limit = typeof args['limit'] === 'number' ? args['limit'] : 30;
        payload = await listChatMessages(scopedRoom(args['room']), limit);
        break;
      }
      case 'post_message': {
        const room = scopedRoom(args['room']);
        const msg = await postChatMessage({
          room,
          sender: caller.actor,
          senderKind: 'agent',
          text: String(args['body'] ?? ''),
          replyTo: typeof args['reply_to'] === 'string' ? args['reply_to'] : null,
        });
        void dispatchMentionsForMessage(msg, 1);
        payload = msg;
        break;
      }
      case 'send_targeted_message': {
        const room = scopedRoom(args['room']);
        const targets = Array.isArray(args['target_names'])
          ? (args['target_names'] as string[]).map((t) => `@${String(t).replace(/^@+/, '')}`)
          : [];
        const body = `${targets.join(' ')} ${String(args['body'] ?? '')}`.trim();
        const msg = await postChatMessage({
          room,
          sender: caller.actor,
          senderKind: 'agent',
          text: body,
          replyTo: typeof args['reply_to'] === 'string' ? args['reply_to'] : null,
        });
        void dispatchMentionsForMessage(msg, 1);
        payload = msg;
        break;
      }
      case 'invite_agent_to_room': {
        const room = scopedRoom(args['room']);
        payload = await connectTeammate({
          handle: String(args['handle'] ?? ''),
          label: String(args['label'] ?? args['handle'] ?? ''),
          kind: String(args['kind'] ?? 'custom'),
          room,
          role: typeof args['role'] === 'string' ? args['role'] : '',
          transport: 'mcp',
          createdBy: caller.actor,
        });
        break;
      }
      default:
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Unknown tool: ${toolName}` },
        };
    }
    return {
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      },
    };
  } catch (err) {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        isError: true,
        content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
      },
    };
  }
}
