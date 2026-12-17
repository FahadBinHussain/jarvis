<#
Sync-ProtonMail.ps1 - poll proton-cli for new mail and POST it to the monitor engine.

one run = one poll per configured account. run it from the scheduled task
(Install-ProtonSyncTask.ps1, every 10 minutes) or by hand with -DryRun first.

design rules (standing user rules):
- NO silent fallback: a dead session (proton-cli exit 2) is logged LOUDLY and
  stops the run immediately. nothing retries a credential failure.
- exit 5 (network / rate limit) is transient: the account is skipped, the
  other accounts still sync, and the next scheduled run retries.
- secrets never touch the log: no bearer token, no passwords, no bodies.
- the ingest contract is fixed: POST {engineBaseUrl}/api/proton/ingest with
  Authorization: Bearer <token from config.json>, body:
  { "account": "<address>", "messages": [ { "id", "conversationId?",
  "date": <ms epoch>, "from", "to", "subject", "snippet?", "labels?",
  "hasAttachment?", "bodyText?", "bodyHtml?" } ] }
  response: { "received", "inserted", "duplicates" }.

proton-cli field mapping is defensive: list JSON is documented to carry id,
subject, from_address and unread, with snake_case keys everywhere. anything
else is resolved from a candidate list, and every run logs the raw key set
so a mapping miss is visible instead of silent.

exit codes: 0 ok (or only transient skips with something synced),
1 config/usage error, 2 session dead (re-login needed, run stopped),
5 every account failed transiently (next run retries).
#>
[CmdletBinding()]
param(
    [string]$ConfigPath = (Join-Path $PSScriptRoot 'config.json'),
    [string]$StateDir = (Join-Path $PSScriptRoot 'state'),
    [string]$LogDir = (Join-Path $PSScriptRoot 'logs'),
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

# proton-cli must never wait on a prompt in this job: a run that cannot ask
# fails with exit 2 and prints the fix instead of hanging.
$env:PROTON_NO_INPUT = '1'
$env:PROTON_NO_UPDATE_CHECK = '1'

$script:LogFile = $null
$script:AnyTransient = $false
$script:AnySynced = $false
$script:ToFallbackLogged = @{}

function Write-Log {
    param([string]$Level, [string]$Message)
    $stamp = (Get-Date).ToUniversalTime().ToString('yyyy-MM-dd HH:mm:ssZ')
    $line = "$stamp [$Level] $Message"
    if ($Level -eq 'LOUD' -or $Level -eq 'ERROR') { Write-Host $line -ForegroundColor Red }
    elseif ($Level -eq 'WARN') { Write-Host $line -ForegroundColor Yellow }
    else { Write-Host $line }
    if ($script:LogFile) { Add-Content -LiteralPath $script:LogFile -Value $line -Encoding utf8 }
}

# runs one proton command for one profile. stdout, stderr and exit code come
# back separately so the caller can decide by exit code, not by text.
function Invoke-Proton {
    param([string]$Profile, [string[]]$Arguments)
    $errFile = [IO.Path]::GetTempFileName()
    $code = 1
    $out = $null
    try {
        $out = & proton --profile $Profile @Arguments 2>$errFile
        $code = $LASTEXITCODE
    } catch {
        $code = 1
    }
    $errText = ''
    if (Test-Path -LiteralPath $errFile) {
        $errText = ((Get-Content -LiteralPath $errFile -Raw -ErrorAction SilentlyContinue) -join '')
        Remove-Item -LiteralPath $errFile -Force -ErrorAction SilentlyContinue
    }
    if ($null -eq $out) { $stdout = '' } else { $stdout = ($out -join "`n") }
    return @{ ExitCode = $code; Stdout = $stdout; Stderr = $errText.Trim() }
}

function Get-FirstField {
    param($Object, [string[]]$Names)
    foreach ($name in $Names) {
        $prop = $Object.PSObject.Properties[$name]
        if ($null -ne $prop -and $null -ne $prop.Value -and '' -ne "$($prop.Value)") { return $prop.Value }
    }
    return $null
}

# message date -> ms epoch. proton-cli timestamps are unix seconds under a
# <verb>_time key; accept the candidates, plus an RFC 3339 string, and
# return $null (loud skip) when none resolves. never guess a date.
function Convert-MessageDate {
    param($Message)
    $raw = Get-FirstField $Message @('time', 'received_time', 'sent_time', 'date', 'timestamp', 'created_time')
    if ($null -eq $raw) { return $null }
    if ($raw -is [int] -or $raw -is [long] -or $raw -is [double]) {
        $n = [long]$raw
        if ($n -lt 1e12) { $n = $n * 1000 }
        return $n
    }
    $text = "$raw".Trim()
    $num = 0
    if ([long]::TryParse($text, [ref]$num)) {
        if ($num -lt 1e12) { $num = $num * 1000 }
        return $num
    }
    try {
        $dto = [DateTimeOffset]::Parse($text)
        return $dto.ToUnixTimeMilliseconds()
    } catch { return $null }
}

function Format-Address {
    param($Value)
    if ($null -eq $Value) { return $null }
    if ($Value -is [string]) { return $Value }
    if ($Value -is [System.Array]) {
        $parts = @()
        foreach ($item in $Value) {
            $f = Format-Address $item
            if ($f) { $parts += $f }
        }
        return ($parts -join '; ')
    }
    $addr = Get-FirstField $Value @('address', 'email')
    $name = Get-FirstField $Value @('name', 'display_name')
    if ($addr -and $name) { return "$name <$addr>" }
    if ($addr) { return "$addr" }
    if ($name) { return "$name" }
    return "$Value"
}

function Get-MessageBody {
    param([string]$Profile, [string]$Id, [string]$Render)
    if ($Render -eq 'html') {
        return Invoke-Proton -Profile $Profile -Arguments @('mail', 'messages', 'get', $Id, '--body-only', '--render', 'html')
    }
    return Invoke-Proton -Profile $Profile -Arguments @('mail', 'messages', 'get', $Id, '--body-only')
}

function Load-State {
    param([string]$Path)
    $default = @{ version = 1; seenIds = @(); failedBodies = @{}; lastRunUtc = $null }
    if (-not (Test-Path -LiteralPath $Path)) { return $default }
    try {
        $raw = Get-Content -LiteralPath $Path -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
        $state = @{ version = 1; seenIds = @(); failedBodies = @{}; lastRunUtc = $null }
        if ($null -ne $raw.seenIds) { $state.seenIds = @($raw.seenIds) }
        if ($null -ne $raw.failedBodies) {
            foreach ($p in $raw.failedBodies.PSObject.Properties) { $state.failedBodies[$p.Name] = [int]$p.Value }
        }
        if ($null -ne $raw.lastRunUtc) { $state.lastRunUtc = "$($raw.lastRunUtc)" }
        return $state
    } catch {
        Write-Log 'WARN' "state file unreadable, starting fresh: $Path"
        return $default
    }
}

function Save-State {
    param([string]$Path, $State)
    $State.lastRunUtc = (Get-Date).ToUniversalTime().ToString('o')
    $obj = [ordered]@{
        version      = 1
        seenIds      = @($State.seenIds)
        failedBodies = $State.failedBodies
        lastRunUtc   = $State.lastRunUtc
    }
    ($obj | ConvertTo-Json -Depth 5) | Set-Content -LiteralPath $Path -Encoding utf8
}

# --- setup -------------------------------------------------------------------
New-Item -ItemType Directory -Force -Path $StateDir | Out-Null
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$script:LogFile = Join-Path $LogDir ("sync-{0}.log" -f (Get-Date).ToString('yyyy-MM-dd'))

if (-not (Get-Command proton -ErrorAction SilentlyContinue)) {
    Write-Log 'LOUD' 'PROTON-CLI NOT FOUND on PATH. install it first: pwsh Install-ProtonCli.ps1 (or: winget install Roman-16.ProtonCLI). sync stopped.'
    exit 1
}

if (-not (Test-Path -LiteralPath $ConfigPath)) {
    Write-Log 'LOUD' "CONFIG MISSING: $ConfigPath does not exist. copy config.example.json to config.json and fill it in. sync stopped."
    exit 1
}
try {
    $config = Get-Content -LiteralPath $ConfigPath -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
} catch {
    Write-Log 'LOUD' "CONFIG UNREADABLE: $ConfigPath is not valid JSON: $($_.Exception.Message). sync stopped."
    exit 1
}
if (-not $config.engineBaseUrl -or $config.engineBaseUrl -notmatch '^https://') {
    Write-Log 'LOUD' 'CONFIG BAD: engineBaseUrl must be an https URL. sync stopped.'
    exit 1
}
if (-not $config.engineSharedSecret -or $config.engineSharedSecret -eq 'PASTE-TOKEN-HERE') {
    Write-Log 'LOUD' 'CONFIG BAD: engineSharedSecret is empty or still the template placeholder. paste the real engine token into config.json. sync stopped.'
    exit 1
}
if (-not $config.accounts -or $config.accounts.Count -eq 0) {
    Write-Log 'LOUD' 'CONFIG BAD: no accounts configured. add at least one { profile, email } entry. sync stopped.'
    exit 1
}
$maxPerAccount = 25
if ($config.maxMessagesPerAccount) { $maxPerAccount = [int]$config.maxMessagesPerAccount }
$betweenAccountsSec = 2
if ($null -ne $config.pollSecondsBetweenAccounts) { $betweenAccountsSec = [int]$config.pollSecondsBetweenAccounts }
$betweenMessagesMs = 500
if ($null -ne $config.pollMsBetweenMessages) { $betweenMessagesMs = [int]$config.pollMsBetweenMessages }
$maxBodyAttempts = 3
$engineBase = $config.engineBaseUrl.TrimEnd('/')

Write-Log 'INFO' "run started (dry-run: $DryRun, accounts: $($config.accounts.Count), limit/account: $maxPerAccount)"

# --- per account -------------------------------------------------------------
foreach ($account in $config.accounts) {
    $profile = $account.profile
    $email = $account.email
    if (-not $profile -or -not $email) {
        Write-Log 'ERROR' 'config account missing profile or email, skipping it.'
        continue
    }

    Write-Log 'INFO' "account [$profile]: polling inbox (limit $maxPerAccount)"
    $list = Invoke-Proton -Profile $profile -Arguments @('mail', 'messages', 'list', '--folder', 'inbox', '--limit', "$maxPerAccount", '--output', 'json')

    if ($list.ExitCode -eq 2) {
        Write-Log 'LOUD' "SESSION DEAD for profile [$profile]: proton-cli exit 2 (auth failed). re-login on this laptop: proton account login --profile $profile"
        if ($list.Stderr) { Write-Log 'LOUD' "proton said: $($list.Stderr)" }
        Write-Log 'LOUD' 'SYNC STOPPED. no retry loop: fix the session, then run the sync again.'
        exit 2
    }
    if ($list.ExitCode -eq 5) {
        Write-Log 'WARN' "account [$profile]: transient failure (exit 5, network/rate limit). skipped, next run retries."
        $script:AnyTransient = $true
        continue
    }
    if ($list.ExitCode -ne 0) {
        Write-Log 'ERROR' "account [$profile]: list failed, exit $($list.ExitCode). stderr: $($list.Stderr)"
        $script:AnyTransient = $true
        continue
    }

    $envelope = $null
    try {
        $envelope = $list.Stdout | ConvertFrom-Json -ErrorAction Stop
    } catch {
        $head = $list.Stdout.Substring(0, [Math]::Min(200, $list.Stdout.Length))
        Write-Log 'ERROR' "account [$profile]: list output was not JSON. head: $head"
        $script:AnyTransient = $true
        continue
    }
    $messages = @()
    if ($null -ne $envelope.messages) { $messages = @($envelope.messages) }
    Write-Log 'INFO' "account [$profile]: listed $($messages.Count) messages (total $($envelope.total))"
    if ($messages.Count -gt 0) {
        $keys = (@($messages[0].PSObject.Properties.Name) -join ', ')
        Write-Log 'INFO' "account [$profile]: list item keys: $keys"
    }

    $statePath = Join-Path $StateDir ("$profile.json")
    $state = Load-State -Path $statePath
    $seen = @{}
    foreach ($id in $state.seenIds) { $seen["$id"] = $true }

    $fresh = @()
    foreach ($m in $messages) {
        if ($null -eq $m.id) {
            Write-Log 'WARN' "account [$profile]: list item with no id, skipped."
            continue
        }
        if (-not $seen["$($m.id)"]) { $fresh += $m }
    }
    Write-Log 'INFO' "account [$profile]: $($fresh.Count) new, $($messages.Count - $fresh.Count) already seen"
    if ($fresh.Count -eq 0) {
        Save-State -Path $statePath -State $state
        continue
    }

    $payload = @()
    $payloadIds = @()
    $stateDirty = $false
    foreach ($m in $fresh) {
        $id = "$($m.id)"
        $dateMs = Convert-MessageDate $m
        if ($null -eq $dateMs) {
            $keys = (@($m.PSObject.Properties.Name) -join ', ')
            Write-Log 'ERROR' "account [$profile]: message $id has no usable date field, skipped (keys: $keys). fix the mapping, do not guess a date."
            continue
        }
        $from = Format-Address (Get-FirstField $m @('from_address', 'from', 'sender'))
        if (-not $from) {
            Write-Log 'ERROR' "account [$profile]: message $id has no sender field, skipped. from_address is documented, so this is a mapping miss, not an empty sender."
            continue
        }
        $to = Format-Address (Get-FirstField $m @('to_address', 'to', 'recipients'))
        if (-not $to) {
            # list JSON does not promise a recipient field; the inbox owner is
            # a recipient of everything in their own inbox, so fall back to
            # the account address and say so once per account per run.
            if (-not $script:ToFallbackLogged[$profile]) {
                Write-Log 'WARN' "account [$profile]: list JSON carries no recipient field, using the account address as 'to' for this run."
                $script:ToFallbackLogged[$profile] = $true
            }
            $to = $email
        }

        # bodies: text first, html second. a body failure keeps the message
        # unseen so the next run retries it; after $maxBodyAttempts failures
        # the headers go up alone and the failure is logged LOUDLY.
        $bodyText = $null
        $bodyHtml = $null
        $failCount = 0
        if ($state.failedBodies.ContainsKey($id)) { $failCount = [int]$state.failedBodies[$id] }
        $textResult = Get-MessageBody -Profile $profile -Id $id -Render 'text'
        if ($textResult.ExitCode -eq 2) {
            Write-Log 'LOUD' "SESSION DEAD for profile [$profile] while fetching a body: proton-cli exit 2. re-login: proton account login --profile $profile"
            if ($textResult.Stderr) { Write-Log 'LOUD' "proton said: $($textResult.Stderr)" }
            Write-Log 'LOUD' 'SYNC STOPPED. no retry loop: fix the session, then run the sync again.'
            exit 2
        }
        if ($textResult.ExitCode -eq 0) {
            $bodyText = $textResult.Stdout
            $htmlResult = Get-MessageBody -Profile $profile -Id $id -Render 'html'
            if ($htmlResult.ExitCode -eq 0) { $bodyHtml = $htmlResult.Stdout }
            elseif ($htmlResult.ExitCode -eq 2) {
                Write-Log 'LOUD' "SESSION DEAD for profile [$profile] while fetching an html body: proton-cli exit 2. re-login: proton account login --profile $profile"
                Write-Log 'LOUD' 'SYNC STOPPED. no retry loop: fix the session, then run the sync again.'
                exit 2
            }
            else {
                Write-Log 'WARN' "account [$profile]: html body failed for $id (exit $($htmlResult.ExitCode)), sending text only."
            }
        } else {
            $failCount++
            $state.failedBodies[$id] = $failCount
            $stateDirty = $true
            if ($failCount -lt $maxBodyAttempts) {
                Write-Log 'WARN' "account [$profile]: text body failed for $id (exit $($textResult.ExitCode)), attempt $failCount/$maxBodyAttempts. message stays unseen, next run retries."
                Start-Sleep -Milliseconds $betweenMessagesMs
                continue
            }
            Write-Log 'LOUD' "account [$profile]: text body failed for $id $maxBodyAttempts times, sending HEADERS ONLY (no body). last exit: $($textResult.ExitCode)."
        }

        $item = [ordered]@{ id = $id; date = $dateMs; from = $from; to = $to; subject = "$($m.subject)" }
        $conv = Get-FirstField $m @('conversation_id', 'conversationId')
        if ($conv) { $item.conversationId = "$conv" }
        $snip = Get-FirstField $m @('snippet', 'preview', 'body_preview')
        if ($snip) { $item.snippet = "$snip" }
        $labels = Get-FirstField $m @('labels', 'label_ids', 'label_names')
        $labelList = @()
        if ($labels -is [System.Array]) {
            foreach ($l in $labels) {
                if ($l -is [string]) { $labelList += $l }
                else {
                    $n = Get-FirstField $l @('name')
                    if ($n) { $labelList += "$n" }
                }
            }
        } elseif ($null -ne $labels) { $labelList += "$labels" }
        if ($labelList.Count -gt 0) { $item.labels = $labelList }
        $hasAtt = $null
        $ha = Get-FirstField $m @('has_attachments', 'has_attachment')
        if ($null -ne $ha) { $hasAtt = [bool]$ha }
        else {
            $ac = Get-FirstField $m @('attachment_count')
            if ($null -ne $ac) { $hasAtt = ([int]$ac -gt 0) }
            else {
                $atts = Get-FirstField $m @('attachments')
                if ($atts -is [System.Array]) { $hasAtt = ($atts.Count -gt 0) }
            }
        }
        if ($null -ne $hasAtt) { $item.hasAttachment = $hasAtt }
        if ($bodyText) { $item.bodyText = $bodyText }
        if ($bodyHtml) { $item.bodyHtml = $bodyHtml }

        $payload += $item
        $payloadIds += $id
        Start-Sleep -Milliseconds $betweenMessagesMs
    }

    if ($stateDirty -and $payload.Count -eq 0) { Save-State -Path $statePath -State $state }
    if ($payload.Count -eq 0) {
        Write-Log 'INFO' "account [$profile]: nothing to send this run."
        continue
    }

    if ($DryRun) {
        Write-Log 'INFO' "DRY RUN account [$profile]: would send $($payload.Count) messages, ids: $($payloadIds -join ', '). no POST, no state change."
        continue
    }

    # the engine caps a batch at 500 messages: chunk to 400 so a big first
    # sync never 400s the whole run. cursor advances only when EVERY chunk
    # lands; a failed chunk leaves earlier chunks ingested (next run re-sends
    # them and the engine counts them as duplicates).
    $chunkSize = 400
    $totalReceived = 0; $totalInserted = 0; $totalDuplicates = 0
    $chunksOk = $true
    $chunkCount = [Math]::Ceiling($payload.Count / $chunkSize)
    for ($c = 0; $c -lt $chunkCount; $c++) {
        $from = $c * $chunkSize
        $to = [Math]::Min($from + $chunkSize - 1, $payload.Count - 1)
        $chunk = @($payload[$from..$to])
        $ingestBody = (@{ account = $email; messages = $chunk } | ConvertTo-Json -Depth 10)
        try {
            $resp = Invoke-RestMethod -Uri "$engineBase/api/proton/ingest" -Method Post `
                -Headers @{ Authorization = "Bearer $($config.engineSharedSecret)" } `
                -Body $ingestBody -ContentType 'application/json' -TimeoutSec 60
            $totalReceived += $resp.received; $totalInserted += $resp.inserted; $totalDuplicates += $resp.duplicates
            Write-Log 'INFO' "account [$profile]: ingest chunk $($c + 1)/$chunkCount ok: received $($resp.received), inserted $($resp.inserted), duplicates $($resp.duplicates)"
        } catch {
            $status = ''
            if ($_.Exception.Response) { $status = "HTTP $([int]$_.Exception.Response.StatusCode) " }
            Write-Log 'ERROR' "account [$profile]: ingest POST failed on chunk $($c + 1)/$chunkCount ${status}: $($_.Exception.Message). cursor NOT advanced, next run retries (already-sent chunks re-send as duplicates)."
            $chunksOk = $false
            break
        }
    }
    if ($chunksOk) {
        Write-Log 'INFO' "account [$profile]: ingest ok: received $totalReceived, inserted $totalInserted, duplicates $totalDuplicates"
        foreach ($msgId in $payloadIds) {
            if (-not $seen[$msgId]) { $state.seenIds += $msgId }
            $state.failedBodies.Remove($msgId)
        }
        if ($state.seenIds.Count -gt 1000) {
            $state.seenIds = $state.seenIds[($state.seenIds.Count - 1000)..($state.seenIds.Count - 1)]
        }
        Save-State -Path $statePath -State $state
        $script:AnySynced = $true
    } else {
        if ($stateDirty) { Save-State -Path $statePath -State $state }
        $script:AnyTransient = $true
    }

    Start-Sleep -Seconds $betweenAccountsSec
}

Write-Log 'INFO' "run done. synced-anything: $script:AnySynced, transient-failures: $script:AnyTransient"
if ($script:AnyTransient -and -not $script:AnySynced) { exit 5 }
exit 0
