# vault-unlock.ps1 -- the monitor's "send to phone" button, server side.
#
# Composes mainframe's 1-tap approval primitives (vault-approval.psm1) instead
# of reimplementing them:
#
#   1. ephemeral RSA-2048 keypair, approval URL + 2-digit match code
#   2. ntfy push (urgent, with an Unlock action) to the topic in
#      MAINFRAME_NTFY_TOPIC / mainframe.config.json / the module's default
#   3. wait for the phone to post back the password encrypted to that public key
#   4. decrypt locally, `bw unlock`, write the session key
#
# every phase is written to -StateFile so the monitor panel can show what is
# happening; the match code goes there too, because the panel is the "terminal"
# the human compares the phone's number against.
#
# the master password never leaves this process: it is decrypted here, used for
# `bw unlock`, and dropped.
#
# exit 0 = unlocked, 2 = timed out / denied, 1 = failed

param(
    [Parameter(Mandatory = $true)][string]$ModulePath,
    [Parameter(Mandatory = $true)][string]$SessionFile,
    [Parameter(Mandatory = $true)][string]$StateFile,
    [string]$NtfyTopic = $null,
    [string]$PromptContext = 'monitor unlock request',
    [string]$Agent = 'browser',
    [string]$Model = $null,
    [int]$TimeoutSeconds = 300
)

$ErrorActionPreference = 'Stop'

function Write-State {
    param([string]$Phase, [string]$Message, [string]$Code = $null, [string]$Url = $null)
    $payload = [ordered]@{
        phase     = $Phase
        message   = $Message
        code      = $Code
        url       = $Url
        agent     = $Agent
        model     = $Model
        context   = $PromptContext
        host      = $env:COMPUTERNAME
        # milliseconds, not .NET's 7-digit 'o': Date.parse() on the api side
        # silently yields NaN for extra fractional digits, which made every
        # phase look fresh forever.
        updatedAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
    }
    try {
        $payload | ConvertTo-Json -Compress | Set-Content -LiteralPath $StateFile -Encoding UTF8 -Force
    } catch {
        # a state file that cannot be written must not abort a real unlock
    }
}

function Fail([string]$Message, [int]$Code = 1) {
    Write-State 'failed' $Message
    Write-Output "FAILED: $Message"
    exit $Code
}

if (-not (Test-Path -LiteralPath $ModulePath)) {
    Fail "approval module not found at $ModulePath (set SECTION_VAULT_APPROVAL in the monitor .env)"
}

try {
    Import-Module $ModulePath -Force -ErrorAction Stop
} catch {
    Fail "could not import $ModulePath -- $_"
}

foreach ($fn in 'Get-VaultNtfyTopic', 'Get-VaultApprovalUrl', 'Send-VaultApprovalNotification', 'Send-VaultRequestExpired',
                'Open-VaultApprovalOnPhone', 'Wait-VaultApprovalCiphertext',
                'Decrypt-VaultApprovalCiphertext') {
    if (-not (Get-Command $fn -ErrorAction SilentlyContinue)) {
        Fail "approval module is missing $fn -- it drifted from what this helper expects"
    }
}

# topic: explicit arg, then the module's own resolution (env / config, no default --
# an unconfigured machine must fail loudly rather than push to a public topic)
if (-not $NtfyTopic) { $NtfyTopic = Get-VaultNtfyTopic }

$rsa = [System.Security.Cryptography.RSA]::Create(2048)
try {
    Write-State 'requesting' 'preparing the approval request'

    # the link must carry this helper's own deadline, otherwise the card can't
    # tell a live request from one this process already stopped waiting for
    $session = Get-VaultApprovalUrl -Rsa $rsa -PromptContext $PromptContext -Agent $Agent -Model $Model -ExpiresInSeconds $TimeoutSeconds
    $code = $session.Code
    $url = $session.Url
    $sid = $session.Sid

    # the code is the whole point of number matching: put it where the human
    # is looking (the panel), not only in a hidden console.
    Write-State 'sent' 'push sent -- compare the code on your phone' $code $url

    # the phone must show who asked: without agent/model the push reads like an
    # attacker's and the match code loses its point.
    $sent = Send-VaultApprovalNotification -Topic $NtfyTopic -Url $url -Code $code -PromptContext $PromptContext -Agent $session.Agent -Model $session.Model
    if (-not $sent) {
        Fail "ntfy push to topic '$NtfyTopic' failed -- check the phone is subscribed to that topic"
    }

    # best effort: a phone on ADB gets the prompt full-screen; no phone attached
    # is not an error, the push already went out.
    try { $null = Open-VaultApprovalOnPhone -Url $url } catch { }

    Write-State 'waiting' "waiting for approval on your phone" $code $url
    $cipher = Wait-VaultApprovalCiphertext -Sid $sid -TimeoutSeconds $TimeoutSeconds -Rsa $rsa

    if ($cipher -eq '__SESSION_ALREADY_UNLOCKED__') {
        $null = Send-VaultRequestExpired -Sid $sid -Code $code
        Write-State 'unlocked' 'vault was already unlocked' $code $url
        exit 0
    }
    if (-not $cipher) {
        # the phone must not keep showing an approvable card for a request this
        # process already abandoned
        $null = Send-VaultRequestExpired -Sid $sid -Code $code
        Write-State 'timeout' "no approval within ${TimeoutSeconds}s -- nothing was unlocked" $code $url
        exit 2
    }

    $password = Decrypt-VaultApprovalCiphertext -Rsa $rsa -Ciphertext $cipher
    if (-not $password) {
        Fail 'approval arrived but the password did not decrypt (wrong key or corrupted payload)'
    }

    Write-State 'unlocking' 'approved -- unlocking the cli' $code $url
    # argv is world-readable on this machine; hand the password to bw through
    # the environment instead and drop it immediately after.
    $env:BW_PASSWORD = $password
    try {
        $sessionKey = & bw unlock --raw --passwordenv BW_PASSWORD 2>&1
    } finally {
        Remove-Item Env:BW_PASSWORD -ErrorAction SilentlyContinue
    }
    if ($LASTEXITCODE -ne 0 -or -not $sessionKey) {
        Fail "bw unlock rejected the approved password -- $sessionKey"
    }

    $dir = Split-Path -Parent $SessionFile
    if (-not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
    # same contract as bitwarden.com\unlock.ps1: the key file is the session,
    # and its mtime is the ttl the monitor reads.
    Set-Content -LiteralPath $SessionFile -Value ([string]$sessionKey).Trim() -NoNewline -Encoding UTF8
    $lastApprovalFile = Join-Path $dir 'last-approval.json'
    $lastApproval = [ordered]@{
        at      = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
        agent   = $Agent
        model   = $Model
        context = $PromptContext
        host    = $env:COMPUTERNAME
        code    = $code
        state   = 'unlocked'
    }
    try {
        $lastApproval | ConvertTo-Json -Compress | Set-Content -LiteralPath $lastApprovalFile -Encoding UTF8 -Force
    } catch {}
    $ttlFile = [System.IO.Path]::ChangeExtension($SessionFile, '.ttl')
    if ($env:MAINFRAME_VAULT_APPROVED_TTL) {
        Set-Content -LiteralPath $ttlFile -Value $env:MAINFRAME_VAULT_APPROVED_TTL -NoNewline -Encoding UTF8
    } else {
        Remove-Item -LiteralPath $ttlFile -Force -ErrorAction SilentlyContinue
    }

    Write-State 'unlocked' 'approved and unlocked' $code $url
    exit 0
} catch {
    Fail "$_"
} finally {
    $rsa.Dispose()
}
