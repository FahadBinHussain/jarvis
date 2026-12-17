# proton-sync — laptop side of the Proton provider (mchk)

polls 4 free Proton accounts with `proton-cli` (roman-16/proton-cli, MIT)
on the laptop and POSTs new decrypted mail to the monitor engine ingest
endpoint. runs as a Windows scheduled task every 10 minutes.

free accounts only. no paid plan is needed anywhere in this setup:
proton-cli works on free accounts, and Proton Bridge (paid) is not used.

## files

- `Sync-ProtonMail.ps1` — the sync. per account: list inbox as JSON,
  fetch bodies for new messages, POST to the engine, advance the cursor.
- `Seed-ProtonAccounts.ps1` — enroll the accounts with the engine once
  (`POST /api/proton/seed`).
- `Install-ProtonCli.ps1` — install proton-cli via winget (>= 5.5.0).
- `Install-ProtonSyncTask.ps1` — install/remove the 10-minute scheduled task.
- `config.example.json` — copy to `config.json` (gitignored) and fill in.
- `state/` — per-profile cursor (seen message ids), gitignored.
- `logs/` — daily logs `sync-YYYY-MM-DD.log`, gitignored.

## contract (fixed, engine side builds against the same)

- ingest: `POST {engineBaseUrl}/api/proton/ingest`,
  `Authorization: Bearer <token from config.json>`,
  body `{ "account": "<address>", "messages": [ { "id", "conversationId?",
  "date": <ms epoch>, "from", "to", "subject", "snippet?", "labels?",
  "hasAttachment?", "bodyText?", "bodyHtml?" } ] }`,
  response `{ "received", "inserted", "duplicates" }`.
- seed: `POST {engineBaseUrl}/api/proton/seed`, same auth,
  body `{ "emails": [...] }`.

## run steps (on the laptop, in this folder)

all commands run from this folder:
`C:\Users\Admin\Downloads\automata-private\monitor\apps\proton-sync\`

### 1. install proton-cli

```powershell
pwsh Install-ProtonCli.ps1
proton --version
```

expect >= 5.5.0. winget package is `Roman-16.ProtonCLI`. if winget
cannot do it, the installer fails LOUDLY and prints the manual commands
instead — there is no silent fallback.

### 2. config

```powershell
Copy-Item config.example.json config.json
```

edit `config.json`: set `engineBaseUrl`, paste the engine token into
`engineSharedSecret`, and fill in the 4 accounts as
`{ "profile": "proton-1", "email": "<first address>" }` and so on.
profile names are yours to pick (short, no spaces); they must match the
profiles you log in under in step 3. `config.json` is gitignored —
never commit it, never copy it anywhere but this laptop.

### 3. log in each account (interactive, laptop only)

first login MUST happen on the laptop (home/residential IP). never run
`proton account login` from a datacenter VM — Proton challenges those
logins with CAPTCHA / phone verification.

```powershell
proton account login --profile proton-1
```

it prompts for the address, the password, and a two-factor code if the
account has one. a two-password account is also asked for its second
password. repeat for `proton-2`, `proton-3`, `proton-4`.

if Proton asks for human verification, proton prints a page like
`https://verify.proton.me/?methods=captcha&token=<token-from-proton-output>`
and waits: open that page in a browser (any device), solve it, then
press Enter in the terminal. NEVER auto-solve a CAPTCHA — a person
solves it, always.

verify each profile after login:

```powershell
proton --profile proton-1 account get
proton account profiles list
```

`Session: valid` + `Unlocked: yes` together mean the profile can act
right now.

### 4. prove the path works

```powershell
proton --profile proton-1 mail messages list --unread --output json
```

expect the JSON envelope: `messages`, `count`, `total`, `page`,
`page_size`, `has_more`. repeat per profile.

### 5. seed the engine

```powershell
pwsh Seed-ProtonAccounts.ps1
```

### 6. dry run, then a real run

```powershell
pwsh Sync-ProtonMail.ps1 -DryRun
pwsh Sync-ProtonMail.ps1
```

read `logs\sync-YYYY-MM-DD.log`: per account it logs how many were
listed, how many were new, the ingest result
(`received / inserted / duplicates`), and the raw list-item key set
(first run) so a field-mapping miss is visible.

### 7. install the scheduled task (elevated PowerShell)

```powershell
pwsh Install-ProtonSyncTask.ps1
Get-ScheduledTask -TaskName 'Monitor Proton Mail Sync' | Format-List State, LastRunTime, LastTaskResult
```

every 10 minutes, as the current user, only while logged on (the
proton-cli sessions live in this user's profile). the installer prints
which engine the task uses — PowerShell 7 (`pwsh`) when present, else
Windows PowerShell 5.1. remove it with
`pwsh Install-ProtonSyncTask.ps1 -Uninstall`.

## failure behaviour (no silent degradation, ever)

| proton-cli exit | meaning | what the sync does |
| --- | --- | --- |
| 0 | ok | — |
| 2 | auth failed / session dead / CAPTCHA | logs LOUDLY naming the profile, STOPS the whole run immediately, exits 2. fix: re-login that profile (step 3). no retry loop. |
| 5 | network / server / rate limit | logs a warning, skips that account, syncs the others, next run retries. |
| 6 / 8 | refused / not supported | logged as an error, account skipped. retrying never helps. |
| other non-zero | — | logged as an error with stderr, account skipped. |

a CAPTCHA inside a scheduled run exits 2 and the log carries the
verification page plus the token to repeat with: solve the page in a
browser, then run the login once interactively with
`--verified <token-from-the-log>` (single-use token). the interactive
login in step 3 is the simpler path — it just waits for Enter.

a failed ingest POST does NOT advance the cursor: those messages stay
unseen and the next run retries them. the engine also dedups
(`duplicates` in the response), so a double POST is harmless.

a body fetch that fails keeps the message unseen for the next run; after
3 failed attempts the headers go up alone and the log says so LOUDLY.

## field mapping notes

list JSON is documented to carry `id`, `subject`, `from_address`,
`unread`. everything else is resolved from a candidate list in
`Sync-ProtonMail.ps1`:

- date: `time`, `received_time`, `sent_time`, `date`, `timestamp`,
  `created_time` (unix seconds, or an RFC 3339 string). no candidate =
  message skipped with a loud error. a date is never guessed.
- sender: `from_address`, `from`, `sender`. missing = message skipped
  with a loud error (`from_address` is documented, so a miss means the
  mapping is wrong, not that the sender is empty).
- recipient: `to_address`, `to`, `recipients`. list JSON does not
  promise a recipient field, so when none resolves the sync uses the
  account address (the inbox owner is a recipient of their own inbox
  mail) and logs one warning per account per run saying so.
- labels / attachments / conversation id / snippet: optional in the
  contract, sent when present, omitted when not.

if the first real run shows different keys in the log, update the
candidate lists in `Sync-ProtonMail.ps1` — do not paper over a miss.

## security notes

- no passwords are stored by these scripts. login is interactive and
  the session lives in proton-cli's own per-profile store. unattended
  re-login is deliberately NOT wired: a dead session stops the sync
  loudly instead of reusing a stored password.
- the only secret on disk is the engine token in `config.json`
  (gitignored). the bearer token, passwords and bodies never appear
  in the logs.
- nothing in this folder may contain a real address or a real secret:
  the repo pre-commit gate (`sanitize-check.ps1 -Staged`) blocks
  plaintext emails and tokens. keep it that way.
