<div align="center">

<img src="public/assets/aigate-icon.svg" width="96" height="96" alt="AIGate AI lock logo">

# AIGate

### Your AI. Your keys. Your control.

**A self-hosted control room for AI credentials, account headroom, and machine activity.**

[Explore the interface](#screenshots) · [Quick start](#quick-start) · [Connect a machine](#connect-a-machine) · [API reference](#api-reference) · [Configuration](#configuration)

Node.js 24+ · SQLite · One runtime dependency · MIT

</div>

[![AIGate master-password entry: mint AI lock branding over a navy flying-token background](docs/screenshots/live-2026-09-15/01-entry-desktop.png)](docs/screenshots/live-2026-09-15/01-entry-desktop.png)

**One vault. A clear view of what is using it.** AIGate stores your credentials, picks Claude **and Codex (ChatGPT)** accounts use-it-or-lose-it style (the soonest weekly reset among accounts with headroom goes first), proxies requests for supported API-key providers, and brings usage and activity into one live workspace.

The official `claude` client can use the explicit `/proxy/claude-code` subscription pool with a stable gateway token. AIGate checks usage every five minutes, selects the eligible account whose weekly allowance resets soonest, and can fail over after a confirmed quota rejection. The original Claude and Codex account-selection paths remain available. See [credential boundaries](#credential-boundaries).

**Transparent proxy:** configure one or two proxy-only keys in `.env`, manually add provider credentials, then use a base URL such as `$AIGATE_URL/proxy/openai/v1`. AIGate substitutes the provider credential while retaining application headers and body bytes, with explicit authentication and HTTP transport exceptions. Complete traffic records are encrypted at rest and available to administrators. See the [transparent proxy guide](docs/TRANSPARENT-PROXY.md) for setup, isolated client bindings, full logging, and multi-field credential storage.

For Claude Code, use `ANTHROPIC_BASE_URL=$AIGATE_URL/proxy/claude-code`, `ANTHROPIC_AUTH_TOKEN=<proxy-only key>`, and `ANTHROPIC_BETAS=oauth-2025-04-20`. The native client appends `/v1/messages`; do not append `/v1` to this base URL. Both five-hour and weekly remaining allowance must be greater than zero. Full setup and retry limits are in the [Claude Code pool guide](docs/TRANSPARENT-PROXY.md#claude-code-subscription-pool).

| Vault | Observe | Operate |
|---|---|---|
| Encrypted account credentials and provider keys, with audited retrieval. | Real usage charts, account limits, connected machines, and streaming activity. | Headroom-aware selection, API-key routing, and a live task board. |

## Screenshots

Captured from the deployed application on **September 15, 2026**. These are live states, including actual limit warnings and an empty task board. Click any screenshot to open the full-resolution PNG.

### The control room

Unlock once to reveal the top menu: **Overview · Accounts · API keys · Activity · Task board**. The master-password entry page stays focused on access, without workspace navigation.

[![AIGate control room showing live usage, account availability, and vault totals](docs/screenshots/live-2026-09-15/03-control-room-desktop.png)](docs/screenshots/live-2026-09-15/03-control-room-desktop.png)

A shared WebGPU token field runs across the entry page, dashboard, and board. Live events trigger visual pulses; the ambient token words are decorative. Canvas 2D provides a fallback, reduced-motion preferences are respected, and animation pauses in hidden tabs. The screenshots capture a frame of that moving background.

<details>
<summary><strong>Accounts — headroom and availability</strong></summary>

### Know which account can work

Inspect usage, refresh headroom, and manage account availability from the same workspace.

[![AIGate Accounts view with real account usage and availability controls](docs/screenshots/live-2026-09-15/04-accounts-desktop.png)](docs/screenshots/live-2026-09-15/04-accounts-desktop.png)

</details>

<details>
<summary><strong>API keys — the provider vault</strong></summary>

### See what is stored and what is working

Browse provider keys with masked hints, status, and management controls. List responses do not expose complete secrets.

[![AIGate API keys view with provider registry, masked key hints, and status](docs/screenshots/live-2026-09-15/05-api-keys-desktop.png)](docs/screenshots/live-2026-09-15/05-api-keys-desktop.png)

</details>

<details>
<summary><strong>Activity — a live view across machines</strong></summary>

### Follow the work

Filter and pause the activity feed to inspect the events arriving from your machines.

[![AIGate Activity view with live machine events and feed controls](docs/screenshots/live-2026-09-15/06-activity-desktop.png)](docs/screenshots/live-2026-09-15/06-activity-desktop.png)

</details>

<details>
<summary><strong>Task board — queue, run, review</strong></summary>

### A shared board for agent work

Create tasks, track worker activity, and review results through TODO, RUNNING, DONE, and ERROR columns. The board API remains internal and unstable.

[![AIGate task board with its four workflow columns and task controls](docs/screenshots/live-2026-09-15/07-task-board-desktop.png)](docs/screenshots/live-2026-09-15/07-task-board-desktop.png)

</details>

<details>
<summary><strong>Mobile — password entry, control room, and task board</strong></summary>

### Password entry

<a href="docs/screenshots/live-2026-09-15/02-entry-mobile.png"><img src="docs/screenshots/live-2026-09-15/02-entry-mobile.png" width="390" alt="AIGate master-password entry on mobile"></a>

### Control room

<a href="docs/screenshots/live-2026-09-15/09-control-room-mobile.png"><img src="docs/screenshots/live-2026-09-15/09-control-room-mobile.png" width="390" alt="AIGate control room on mobile"></a>

### Task board

<a href="docs/screenshots/live-2026-09-15/08-task-board-mobile.png"><img src="docs/screenshots/live-2026-09-15/08-task-board-mobile.png" width="390" alt="AIGate task board on mobile"></a>

</details>

**[All screenshot files](docs/screenshots/live-2026-09-15/) · [Download the PNG collection](docs/screenshots/live-2026-09-15/aigate-live-screenshots.zip) · [Capture metadata](docs/screenshots/live-2026-09-15/capture-info.json)**

The folder also includes an [interactive gallery](docs/screenshots/live-2026-09-15/index.html) with thumbnails, favorites, full-size previews, and side-by-side comparison. Download or clone the repository and open that HTML file locally; GitHub displays its source. [Preview the gallery](docs/screenshots/live-2026-09-15/gallery-desktop.png).

## What ships

| Capability | Implemented behavior |
|---|---|
| **Encrypted vault** | AES-256-GCM storage for Claude account tokens and provider API keys. List endpoints return metadata; authenticated selection and key-fetch routes return the requested credential and record access. |
| **Account selection** | Use it or lose it: of the accounts under the cutoff, the one whose **weekly window resets soonest** is picked first, so quota that is about to expire is spent before quota that carries over. Accounts with nothing spent this week (no weekly reset yet) come after; ties go to the lowest worst-window usage. Skips disabled, parked, and over-cutoff accounts, and recovers eligibility as limits reset. The default cutoff is 95%. |
| **Per-account usage cap** | Optional `cap_pct` (integer 1–100) per account, set from the card's edit form or `PATCH /api/accounts/:name` (also accepted by `POST /api/accounts`; re-adding a token keeps it). It **replaces** the global cutoff for that one account, in either direction: cap `50` stops using it at 50%, cap `99` lets it run to 99% though the default is 95%. No cap (`null`) = the global cutoff. `/api/usage` reports each account's `cap_pct` and effective `cutoff`. |
| **Google Antigravity usage** | The dashboard shows each Antigravity account (Gemini and Claude/GPT groups, five-hour and weekly windows) next to the Claude and Codex cards. aigate never holds that login and never calls Google: `clients/aigate-agy-usage.sh` runs `agy usage` on a box that has the login in a private HOME and posts only the printed percentages to `POST /api/antigravity/usage`. Read them back from `GET /api/usage/antigravity` or the `antigravity` field of `/api/stats`. One row per account name, so a second account is just another run with a different `AGY_ACCOUNT`. |
| **Usage polling** | Checks real five-hour and seven-day rate-limit utilization every five minutes by default. Claude setup-token checks use captured minimal inference requests and consume allowance. Unchecked or stale pool usage stays ineligible. |
| **Claude Code pool** | `/proxy/claude-code` selects manually added subscription tokens with fresh positive remaining allowance in both windows, soonest weekly reset first. Confirmed quota refusals can fail over internally while the client's gateway token and model stay unchanged. |
| **Codex (ChatGPT) accounts** | Accounts carry a `kind` (`claude` or `codex`); the two pools never mix in selection. A Codex row stores the whole `auth.json` encrypted, polls `wham/usage` for real 5h and weekly utilization, and refreshes its own OAuth tokens late and server-side. See [Codex accounts](#codex-chatgpt-accounts). |
| **Provider registry** | A 67-provider catalog, add-key controls, bulk import, normalized key intake, liveness probes where supported, and masked key hints. |
| **API-key proxy** | Anthropic Messages, OpenAI Chat Completions, and Responses endpoints with provider routing, server-side key injection, streaming, and audited key failover. |
| **Client integration** | The `ai` front door runs the official `claude` or `codex` binary on the account aigate picks (soonest weekly reset with headroom left), parks exhausted accounts, and retries with the next eligible one. Global overload responses retry the same account. `ai usage` prints every account's live meters. |
| **Live interface** | WebSocket updates, interactive usage charts, account and key management, a filtered activity feed, responsive navigation, and the shared token background. |
| **Task board** | Atomic task claims, worker heartbeats, drag reordering, results, follow-ups, and retries. Its API is internal and may change. |
| **Spend ledger** | Per-host collectors turn Claude Code and Codex usage into content-free events, priced at list price from a dated table. The dashboard **Spend** section shows API-equivalent value, API-key spend and unattributed value as three separate dollar figures, never summed. See [Spend](#spend). |
| **Audit and recovery** | Credential access and mutations are logged; legacy prompt hooks scrub their summaries. Transparent exchanges retain complete encrypted application traffic, including bodies and credentials. DB-backed health checks, a watchdog, a boot encryption canary, and daily snapshots support operations. |
| **Verification** | **200 automated tests passed** for the September 15 release, including HTTP and client behavior checks. Desktop/mobile rendering and WebGPU were also checked in a browser. See [testing](docs/TESTING.md) and [UI implementation notes](docs/UI-REDESIGN.md). |
| **Small runtime** | Node.js 24+, built-in `node:sqlite`, and `ws` as the single runtime dependency. No frontend build step. |

## Architecture

```mermaid
flowchart LR
  Client["Your machines"] -->|"select account"| Vault["AIGate<br/>Encrypted vault + usage poller"]
  Vault -->|"selected credential"| Claude["Official claude binary"]
  Claude -->|"direct request"| Anthropic["Anthropic"]
  Claude -->|"stable proxy key, optional"| Pool["AIGate Claude Code pool"]
  Vault --- Pool
  Pool -->|"selected setup token"| Anthropic
  Vault -->|"auth.json"| Codex["Official codex binary"]
  Codex -->|"direct request"| OpenAI["ChatGPT / OpenAI"]
  Client -->|"API-key request"| Proxy["AIGate API-key proxy"]
  Vault --- Proxy
  Proxy -->|"vaulted provider key"| Providers["API providers"]
  Vault -->|"WebSocket events"| UI["Live control room + task board"]
  style Vault fill:#071825,color:#e9fff9,stroke:#67efd6,stroke-width:2px
  style Proxy fill:#071825,color:#e9fff9,stroke:#67efd6
  style UI fill:#071825,color:#e9fff9,stroke:#67efd6
```

The original launcher path requests an eligible account, then launches the official `claude` binary with that credential (or, for Codex, writes the picked account's `auth.json` and launches the official `codex` binary). Prompt hooks re-check headroom and record activity. Alternatively, the Claude client can connect to the explicit subscription pool using a stable proxy key; AIGate then owns account selection, usage observation, bounded quota failover and full encrypted attempt capture.

For API-key requests, AIGate is in the request path: it selects a working provider key, injects it server-side, and streams the upstream response. The supported routes and model mappings are documented in the [API reference](#api-reference).

### 🎯 How an account gets picked

Every launcher (`ai`, T3 Code, cmux, the desktop helpers) asks `GET /api/select`, and the answer follows one rule: **use it or lose it** ⏳. Weekly quota that is about to reset gets spent before quota that carries over, so nothing expires unused.

```mermaid
flowchart TD
  Ask["🖥️ GET /api/select · kind = claude or codex"] --> Gate{"🚦 Eligible?"}
  Gate -->|"disabled · needs re-auth · parked · no token"| Skip["⛔ skipped"]
  Gate -->|"worst window at or over the cutoff (95%)"| Skip
  Gate -->|"Codex only: token expired or refresh_unknown"| Skip
  Gate -->|"✅ yes"| K1["1️⃣ polled accounts before never-polled ones"]
  K1 --> K2["2️⃣ a weekly reset still ahead beats none or one already past"]
  K2 --> K3["3️⃣ soonest weekly reset first ⏰"]
  K3 --> K4["4️⃣ tie → lowest worst-window %"]
  K4 --> K5["5️⃣ tie → least recently polled"]
  K5 --> Pick["⭐ the pick"]
  style Pick fill:#071825,color:#e9fff9,stroke:#67efd6,stroke-width:2px
  style Skip fill:#2a1015,color:#ffe9ec,stroke:#ff6b81
```

| Rule | Why |
|---|---|
| 🧊 A reset in the past counts as *no* window | An idle account keeps its last-known reset after the week rolls over. Treating that stale timestamp as "soonest" would start a fresh week on it while another account's quota expired unused. |
| 🔁 Retries skip what already failed | `?exclude=a,b` drops accounts the client just saw fail; the ranking is otherwise identical. |
| Distinct selection paths | `ai usage` and `/api/select` use the legacy selector cutoff. Claude dashboard badges follow `/api/proxy/claude-code/status`, which requires fresh positive allowance in both windows and can choose a different account. |

<details>
<summary><b>📊 Peek at the queue — <code>GET /api/usage</code></b></summary>

```bash
curl -s -H "Authorization: Bearer $AIGATE_TOKEN" "$AIGATE_URL/api/usage/claude" \
  | jq -r '.[] | "\(.account)\t\(.status)\t7d \(.seven_day.pct)%\tresets in \(.seven_day.resets_in)"'
```

```text
spare      at_limit   7d 100%   resets in 3d 6h
personal   ok         7d 71%    resets in 4d 16h
work       ok         7d 52%    resets in 9h 42m
```

`work` is the pick: it is under the cutoff and its week ends first. `spare` is skipped until its reset. Swap `claude` for `codex` for the ChatGPT pool, or drop the suffix for both.

</details>

### Credential boundaries

Claude OAuth setup tokens belong in **accounts**. The explicit `/proxy/claude-code` route selects manually added Claude accounts and substitutes their token server-side. Provider API-key routes use **provider_keys** or the encrypted **proxy_credentials** bundles and continue to reject Claude setup tokens at intake and retrieval. The original selector returns credentials to authenticated callers, so clients using selection or explicit key retrieval do receive those credentials.

Transparent proxy clients use either optional `.env` keys `AIGATE_PROXY_TOKEN` / `AIGATE_PROXY_TOKEN_2` with `/proxy/<provider>/...`, or a manually registered key hashed in **proxy_clients** and bound to a specific API credential. None grants administrative access. Preset API-key routes use the newest manually registered credential for their provider; `/proxy/claude-code` uses the quota-aware account pool. Explicit bindings isolate one API credential. The older model-routing proxy retains the AIGate administrator bearer for compatibility; its behavior differs from the [transparent relay](docs/TRANSPARENT-PROXY.md). Credentials and client bindings require explicit authenticated administrative actions and are never learned from proxy traffic.

For request paths, credential boundaries and technical references, read [COMPLIANCE.md](COMPLIANCE.md).

### Interactive provider setup

Use the executable [provider setup scripts](setupscripts/README.md) to register
credentials manually, one account at a time:

```bash
./setupscripts/codex_aigate_setup_script
./setupscripts/claude_code_aigate_setup_script
./setupscripts/aws_aigate_setup_script
./setupscripts/fal_aigate_setup_script
./setupscripts/replicate_aigate_setup_script
./setupscripts/openrouter_aigate_setup_script
```

Every catalog provider has a `<provider>_aigate_setup_script` launcher. Native
login scripts use fresh temporary authentication folders and remove them after
the attempt; API-key scripts use hidden manual input. Direct saves require the
Aigate administrator token and metadata read-back. AWS collects its complete
access-key, secret, region and optional session-token bundle. Native Muse, Kimi
Code and Grok bundles, plus cloud signing bundles, are stored with explicit
storage-only limits; their registration does not enable a new proxy adapter.

### Claude full login for Code Mode

A setup token has only `user:inference`; experimental Code Mode also needs the
organization policy/profile scopes from a full Claude login. A Claude account can
store both its setup token and an encrypted full login. Send `oauth_json` to
`POST /api/accounts` or `PATCH /api/accounts/:name`: either the `claudeAiOauth`
object, the whole credentials JSON containing it, or its JSON string.
`accessToken`, `refreshToken`, and `expiresAt` (epoch milliseconds) are required.
Token values must start with `sk-ant-oat` (access) and `sk-ant-ort` (refresh).
Epoch millisecond fields must be at least 1e12. Include the original `scopes`
and `refreshTokenExpiresAt` when available. New accounts still need a `setup_token`; an existing Claude account can receive
`oauth_json` alone. Codex accounts reject `oauth_json`.

Aigate must be the **only refresher** of this login. Retire the source login from
other clients after importing it; clients receive only the access token, never
the rotating refresh token. The server refreshes with less than six hours left
(capped at half the stored token lifetime), with at least ten minutes between attempts. It checks every
minute independently of usage polling, refreshing idle logins
at least daily (including parked/disabled accounts). Rotations are durably saved
before handout, with four persistence attempts total and backoff on failure. Select
waits at most ten seconds for refresh and can return the still-valid current
access token while refresh continues in the background. A 429 or 400
`invalid_request`/`invalid_scope` clears pending and backs off using Retry-After
(seconds or HTTP date), defaulting to five minutes and capped at one hour; the
ten-minute minimum attempt gap still applies. `invalid_grant` requires a new
login; an uncertain request or a crash during refresh halts automatic refresh. Reimport a fresh login to recover.
Neither flag changes setup-token health or normal account selection.

`GET /api/select?full=1` uses the same account ranking and returns the normal
response plus `oauth_access_token`, `oauth_expires_at` (milliseconds), and
`oauth_scopes` when healthy. Otherwise it returns the normal setup token plus
`full_unavailable` (`not_present`, `needs_reauth`, `refresh_unknown`,
`refresh_unreachable`, `refresh_backoff`, `refresh_inflight`, `access_expired`,
or `decrypt_failed`). Without `full=1`
the selection response is unchanged; `dry=1` never refreshes or returns tokens.
`GET /api/accounts` and `/api/usage` expose `has_full_login`, `oauth_expires_at`,
`oauth_reauth_needed`, and `oauth_refresh_unknown`, without secrets.

Set `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1` when running `clients/aigate-run.sh` to
request the full access token as `CLAUDE_CODE_OAUTH_TOKEN`. If unavailable, the
wrapper uses the setup token and warns once that Code Mode will not start. Full
login launches print the access token expiry time and instruct you to relaunch
with `--continue` after expiry to fetch a fresh token.

Server configuration: `AIGATE_CLAUDE_OAUTH_REFRESH_AHEAD_S=21600` (six hours),
`AIGATE_CLAUDE_OAUTH_TOKEN_TIMEOUT_MS=60000`,
`AIGATE_CLAUDE_OAUTH_TOKEN_URL=https://platform.claude.com/v1/oauth/token`, and
`AIGATE_CLAUDE_OAUTH_CLIENT_ID=9d1c250a-e61b-44d9-88ed-5944d1962f5e`.
Refresh uses JSON `{grant_type:"refresh_token", refresh_token, client_id, scope}`,
with the stored scopes joined by spaces (the official client's default scopes
when omitted). Claude Code 2.1.330's embedded `Xle` function confirms this shape;
its response supplies `access_token`, optional `refresh_token`, `expires_in`,
`scope`, and optional `refresh_token_expires_in`. Tests use a local mock endpoint.

### Codex (ChatGPT) accounts

Codex accounts sit in the same `accounts` table as Claude accounts, partitioned by `kind` (`claude` default, or `codex`). Selection, health counts, and the dashboard keep the two pools separate; Claude fields and `/health` counters keep their original meaning.

**Adding one.** `POST /api/accounts` with `kind: "codex"`, an `account` name (no spaces or slashes), and `auth_json` as an object or a JSON string. Two shapes are accepted and normalized to the canonical `auth.json`:

| Shape | Looks like |
|---|---|
| Real Codex login | `~/.codex/auth.json`: `{ "tokens": { "id_token", "access_token", "refresh_token", "account_id" }, "last_refresh" }` |
| Flat file | `{ "type": "codex", "access_token", "refresh_token", "id_token", "account_id", "expired", "last_refresh" }` (local-offset timestamps are converted to UTC) |

`access_token` and `refresh_token` are required. `account_id` comes from the file or the token's ChatGPT claim, and email and plan are read from the JWT claims. A Claude `setup_token` sent with `kind: "codex"` is a `400`, `auth_json` on a Claude account is a `400`, and reusing a name across kinds is a `409`. A second row for a ChatGPT account that is already vaulted is a `409`.

```bash
curl -X POST http://localhost:20200/api/accounts \
  -H "Authorization: Bearer $AIGATE_TOKEN" -H 'content-type: application/json' \
  -d "{\"kind\":\"codex\",\"account\":\"gpt_1\",\"auth_json\":$(cat ~/.codex/auth.json)}"
```

Or run `ai codex adopt` on a box that is already logged in to `codex`; it POSTs that box's `auth.json` to `/api/codex/sync` (see below).

**Usage polling.** Every poll cycle, and on `POST /api/accounts/:name/refresh`, aigate reads `chatgpt.com/backend-api/wham/usage` with the account's own access token. Windows are slotted by their length, never by primary/secondary: up to six hours is the "five hour" meter, longer is the weekly one (Pro plans report only a weekly window, so the 5h meter is hidden for them). `limit_reached` pins the worst window to 100%. A poll that fails or returns a changed shape keeps the last known values.

**Refresh is server-owned and late.** Codex refresh tokens rotate with reuse detection, so exactly one caller may spend one. aigate does the refresh itself, through the official token endpoint (`auth.openai.com/oauth/token`) with the public Codex CLI client id (an OAuth protocol requirement: the tokens were issued to that client, and the refresh call sends no fake user-agent), and clients simply receive a fresh `auth.json`.

- **Late, by design:** a refresh happens only when the access token is within `AIGATE_CODEX_REFRESH_AHEAD_S` of expiry, **default 4 days (`345600`)**. Every refresh rotates the token family and orphans long-lived holders such as the Codex desktop app, so aigate refreshes as late as it safely can. Four days is also the keeper's adoption window: every token aigate hands out carries at least four days, which is how long a holder's [keeper](#the-codex-keeper) has to adopt a rotation before that holder would refresh on its own and revoke the family.
- **Single-flight:** concurrent callers for one account share a single in-flight refresh.
- **Persist first:** the rotated tokens are written to the vault (synchronous, durable) before anything else, because they exist nowhere else.
- **Dead tokens:** `invalid_grant` and similar verdicts from the token endpoint set `reauth_needed` and fire an alert (once, on the 0 to 1 edge).
- **Selection** skips accounts whose access token has already expired, and a failed early refresh never withholds a token that is still valid.

#### `refresh_unknown`: the "did that spend my token?" halt

A refresh token is single use. If the token call may have *reached* OpenAI and then failed without a verdict, the token may already be spent, and retrying could revoke the whole family. In that case aigate sets `refresh_unknown` on the row, alerts, and **halts auto-refresh** for it.

| Outcome of the token call | Result |
|---|---|
| Fails **before the request was sent**: only `ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`, connect-timeout (`UND_ERR_CONNECT_TIMEOUT`), `ENETUNREACH`, `EHOSTUNREACH` | transient, nothing changes, retried later |
| Response timeout, `ECONNRESET`, any other network error, a 5xx, a non-JSON 200, a 200 without `access_token`, or a failed persist | **`refresh_unknown`**, auto-refresh halted |
| `401`, or `400` with `invalid_grant` / `refresh_token_reused` / expired / revoked wording | `reauth_needed` (token is dead, log in again) |

`ECONNRESET` is deliberately not treated as pre-send: it can arrive after the server read the body and spent the token.

Clear `refresh_unknown` with any of:

1. `POST /api/codex/sync` with a newer login (what `ai codex adopt` does); an applied sync clears it.
2. Re-add the account (`POST /api/accounts`); the upsert resets it.
3. `POST /api/accounts/:name/refresh?force=1`, the explicit operator override (audited as `refresh_unknown cleared (force)`), followed by a normal poll.

`refresh_unknown` shows per account in the account list and as `codex_refresh_unknown` on `/health`.

#### The restore guard (`codex-ledger.json`)

Restoring an old vault backup would silently put an already-spent refresh token back in the DB. To catch that, aigate keeps a small ledger **outside** the database, `data/codex-ledger.json` beside `aigate.db` (any other DB filename gets `<db>.codex-ledger.json`; override with `AIGATE_CODEX_LEDGER`). It holds, per ChatGPT account id, the `last_refresh` and a short **fingerprint** (hash) of the refresh token, never the token. It is written atomically (fsync + rename, mode 600) after each durable credential write.

At boot, any codex row whose stored login is *behind* the ledger is marked `refresh_unknown`, logged as `codex-restore-guard`, and alerted. A row that is *ahead* of the ledger (crash between the DB write and the ledger write) is not stale; the ledger heals. A missing or unreadable ledger is seeded from the DB and the guard is skipped for that boot.

> [!IMPORTANT]
> **Operator rule:** after restoring a vault backup, expect codex rows to halt until fresh tokens are pushed. Run `ai codex adopt` from a box that holds the current login (or use `/api/accounts/:name/refresh?force=1` once you have verified the stored token is still good). Do not restore `aigate.db` and delete `codex-ledger.json` to make the warning go away; that only hides the problem.

**Keeper read.** `GET /api/codex/auth?account_id=&host=` returns the vault's *current* `{account, kind, auth_json, last_refresh, token_exp, reauth_needed, disabled}` for that ChatGPT account id (`400` without `account_id`, `404` if none). It never picks, refreshes, or parks, and is audited as `codex-keep`. It exists so a box's keeper can reload a rotated token instead of spending a dead one.

**Sync back.** `POST /api/codex/sync` accepts `{auth_json}` from a client whose own login rotated (the desktop app, or a manual `codex login`). It finds the row by `account_id` (`404` if none) and applies the file only when its refresh token differs and its `last_refresh` is newer. An applied sync also clears `reauth_needed` and `refresh_unknown`. It replies `{ok, applied, reason}`, with `applied:false` and a reason such as `same refresh_token`, `not newer than stored last_refresh`, or `refresh in flight`. `auth_json` must carry `last_refresh`.

#### The Codex keeper

Rotation on the server means a box's `~/.codex/auth.json` goes stale. The **keeper** (`aigate-codex.sh --keep`) brings the on-disk login in step with the vault for the account it is *already* logged in as. It never picks and never switches account, and it fails open (any aigate trouble is a no-op). It runs at the start of every `ai codex` invocation and on a schedule that `clients/install.sh` installs:

| Platform | Scheduler | Cadence |
|---|---|---|
| macOS | launchd agent `ai.shoemoney.aigate-codex-keeper` | every 5 minutes |
| Linux | `systemd --user` timer `aigate-codex-keeper` (`Persistent=true`, catches up after suspend or being off) | every 5 minutes |
| Linux without systemd | crontab line `*/5 * * * *` tagged `# aigate-codex-keeper` | every 5 minutes |

When the scheduler fires at boot or on wake before the network is up, an *unreachable* aigate (connect refused, timeout, DNS) is retried with backoff (`AIGATE_KEEP_BACKOFF`, default `5 10 20 40 60 60` seconds, about 4 minutes) and then given up until the next tick. `401`, `404`, and `503` are answers, not outages, and are not retried. Set `AIGATE_NO_LAUNCHD`, `AIGATE_NO_SYSTEMD`, or `AIGATE_NO_CRON` to `1` at install time to skip activation. If the vault's copy is flagged `reauth_needed`, the keeper never writes it to disk; if this box holds the same account with a *newer* login, it pushes that to the vault, which is how a re-login repairs a halted account.

**Sticky account.** While a `codex` process for this `CODEX_HOME` is alive, `ai codex` does **not** switch the on-disk account (the keeper just keeps it current), because swapping the login under a running codex would make it spend a token the vault already rotated. It switches, and says so on stderr, only if that account is exhausted, needs re-auth, or is disabled, or when `AI_CODEX_FORCE=1`.

**Newest codex binary.** `AIGATE_CODEX_BIN` wins when set; otherwise the highest `--version` among `~/.local/bin/codex`, `/opt/homebrew/bin/codex`, and `/usr/local/bin/codex` is used, so a stale copy never shadows a newer one (the decision is cached for an hour in `~/.claude/aigate/codex-bin.cache`).

**Honest user-agent.** The usage poll identifies itself as `aigate/<version> (codex-usage)` (override with `AIGATE_CODEX_UA`); no `codex_cli_rs` impersonation is used.

### Task lifecycle

Create a card with `POST /api/board`. A worker claims it atomically with `POST /api/board/claim`, sends `/api/board/activity` heartbeats, and posts a result to move it into DONE or ERROR. Follow-up and retry operations re-queue work. The UI combines WebSocket updates with worker polling; stale workers are pruned after five minutes.

---

## Quick start

```bash
git clone https://github.com/shoemoney/aigate && cd aigate
cp .env.example .env
# Edit .env and set:
# AIGATE_TOKEN: a long random bearer token
# AIGATE_ENCRYPTION_KEY: the output of openssl rand -hex 32
# AIGATE_DASHBOARD_PASSWORD: your master password
npm install          # installs ws
npm start            # http://localhost:20200
```

 **Requires Node.js 24 or newer.** Open [localhost:20200](http://localhost:20200) and unlock with your master password.

**Docker:** `docker compose up -d`

Add a Claude account (mint the token with `claude setup-token` while logged into that account):

```bash
curl -X POST http://localhost:20200/api/accounts \
  -H "Authorization: Bearer $AIGATE_TOKEN" -H 'content-type: application/json' \
  -d '{"account":"max_1","setup_token":"sk-ant-oat01-…","label":"personal"}'
```

<details>
<summary><b>The <code>setup-token</code> gotcha that trips everyone</b></summary>

`claude setup-token` shows **two** screens. The browser **"Authentication Code"** page (`code#state`, *"Paste this into Claude Code"*) is **not** the token — it goes back into the waiting terminal, which then prints the real **`sk-ant-oat01-…`**. *That* line is what aigate stores.
</details>

Add a provider key:

```bash
curl -X POST http://localhost:20200/api/keys \
  -H "Authorization: Bearer $AIGATE_TOKEN" -H 'content-type: application/json' \
  -d '{"provider":"openrouter","key":"sk-or-v1-…","label":"prod"}'
```

You can also open **API keys** in the dashboard, choose a provider, and add the key. The server trims quoted pastes and rejects accidental `export NAME=…` assignments with a `400` response.

---

## Connect a machine

**One installer sets up the `ai` command (plus `ai-desktop`).** It routes the official `claude` and `codex`
binaries through aigate's selector, and for Claude unsets stray `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` /
`ANTHROPIC_BASE_URL`, preflight-**warns** on shadow logins + `BASE_URL` hijacks, and (in
headless `-p` mode) detects over-limit and retries the next account — with **clean stdout**
(all banners on stderr, so piping `ai -p` output stays pure).

```bash
AIGATE_URL='https://aigate.example.com' AIGATE_TOKEN='…' bash clients/install.sh
ai -p 'hi'          # Claude replies using the account aigate picks
ai codex exec 'hi'  # Codex on the ChatGPT account aigate picks
```

The installer writes the `aigate-*.sh` scripts, `hydrate.sh`, and `env` into `~/.claude/aigate/`, installs `ai` and `ai-desktop` into `~/.local/bin/`, and auto-detects the `claude` binary. It removes an old installer-written `cc` and retires the legacy CLIProxyAPI-era `aigate-gpt.sh` shim (moved aside to `.bak-removed-*`). **CLIProxyAPI is no longer used anywhere**; Codex goes straight through `aigate-codex.sh`.

### `ai` — one front door

| Command | Runs |
|---|---|
| `ai [claude] …` | official `claude` on the Claude account aigate picks (Claude-in-Chrome on by default; `--no-chrome` opts out) |
| `ai codex …` · `ai gpt …` | official `codex` on the ChatGPT account aigate picks (also reached by `--model gpt*`, `sol*`, or `codex*`) |
| `ai kimi …` | `claude` against Kimi K3 (see [`ai kimi`](#ai-kimi--kimi-k3-via-aigate)); also `--model kimi*` or `k3*` |
| `ai muse …` | `claude` against Meta Muse; also `--model muse*` or `spark*`. `ai muse cli …` runs Meta's own `muse` CLI instead |
| `ai usage [--json]` | live table of every Claude and Codex account (5h and weekly meters, resets, flags), with a star on the next pick; `--json` prints `{accounts, next}` |
| `ai desktop codex` · `ai desktop claude` | relaunch a desktop app on the recommended account (below) |
| `ai codex adopt` | POST this box's `~/.codex/auth.json` to `/api/codex/sync` (recovery and first import) |

A `--model` flag selects the route and is stripped before the binary sees it. Headless `-p` on the Claude route auto-adds `--dangerously-skip-permissions` so it never hangs on the trust prompt.

**Codex route (`aigate-codex.sh`).** It asks `GET /api/select?kind=codex`, backs up any existing `auth.json` once (`auth.json.bak-pre-aigate-*`), writes the picked account's `auth.json` atomically with mode 600, then runs the real `codex`. `-p`/`--print` becomes `codex exec` with clean stdout, and on a usage-limit failure it parks the account via `POST /api/events/limit` and retries the next one (up to three). A token that codex rotated locally is synced back to aigate on exit, and before a new pick if it differs from the vault's copy. If aigate is down, unauthorized, or has no account, it says why on stderr and runs plain `codex` on the existing login. Defaults: model `gpt-6.1-sol` (`AI_GPT_MODEL`), effort `high` (`AI_GPT_EFFORT`), and approvals/sandbox bypassed unless `AI_GPT_YOLO=0` or you pass your own sandbox flags. `AI_CODEX_FORCE=1` silences the "another codex is running" warning; `AIGATE_CODEX_BIN` and `AIGATE_CODEX_HOME` override the binary and home.

**Desktop apps.** `ai desktop codex` runs the keeper, then selects and writes through `aigate-codex.sh --write-only` (sticky: if another codex is live on this `CODEX_HOME` its account is kept, and the account actually written is the one reported), then quits and relaunches the ChatGPT/Codex app, which reads that file at start, so the switch is real. `ai desktop claude` is **display-only**: it launches Claude.app and prints which account aigate recommends, but cannot switch it. Measured on 2026-08-20, Claude for Desktop spawns its Code runtime through a helper that overwrites `CLAUDE_CODE_OAUTH_TOKEN` with the app's own signed-in credential, so the app runs on whatever account is signed in inside it. Sign in to the recommended account yourself.

> [!IMPORTANT]
> The **live copies are `~/.claude/aigate/*`** — editing `clients/*.sh` in the repo changes
> nothing on a box until you **re-run `clients/install.sh` there**. Ship client-script
> changes by re-running the installer on each machine.

| File | Role |
|---|---|
| `install.sh` | installs `ai` + `ai-desktop` + `~/.claude/aigate/` + env; auto-detects `claude`; wires MCP-key hydration into the shell |
| `ai` / `ai-desktop` | the front door and the desktop relauncher described above |
| `aigate-codex.sh` | the Codex route: select `kind=codex`, write `auth.json`, run the official `codex`; parks and retries on a usage limit; syncs rotated tokens back |
| `aigate-run.sh` | the Claude route behind `ai` — select → set token → unset stray `ANTHROPIC_*` (incl. `BASE_URL`) → run `claude`; **interactive sessions auto-switch** on exhaustion — relaunch `claude --continue` on the next account, **no `[Y/n]`**, same conversation; **retry-on-limit** in `-p` mode (real limit → **15m park** + next account; transient **529 → wait 10s, retry the SAME account, no park**) w/ clean stdout; preflight-warns **shadow logins** + `BASE_URL` hijacks |
| `aigate-kimi.sh` | **[Kimi K3 only]** — run the official `claude` binary against Kimi's Anthropic-compatible endpoint; fetches the `sk-kimi` key from the vault (audited, host+IP); atomic-writes a cache (mode 600) so parallel swarms survive vault blips; maps every model tier onto Kimi; adds `--dangerously-skip-permissions` in `-p` headless mode; bypasses the Claude-account warden (Kimi has no OAuth) but **stays a selector** — still the real binary, your own vaulted key, **never a proxy** |
| `t3-*.sh` | **T3 Code launchers** (a driver's "Binary path" / an ACP agent's "Executable override"): `t3-claude.sh` + `t3-codex-cli.sh` put the account warden under T3's native Claude and Codex drivers. **One `t3-<instance>-cli.sh` per non-Claude provider** runs that provider's **real CLI** and finds it wherever this box installed it: `t3-kimi-cli.sh` / `t3-gemini-cli.sh` (ACP, the CLIs' own logins), `t3-qwen-cli.sh` (ACP, exports `~/.qwen/.env` first, since otherwise a project's own `.env` shadows the DashScope key), `t3-muse-cli.sh` (your `muse login`, drops any stray `META_API_KEY`), `t3-facebook-cli.sh` (Muse on the vaulted `meta` key as `META_API_KEY`: cached 600, fails rather than fall back to the login, `--version` never waits on the vault). `t3-anthropic-compat.sh` + its `t3-<provider>.sh` symlinks run the real `claude` against a compat endpoint instead, which only makes sense for models with no CLI of their own: a Claude-driver instance only ever shows Claude model names |
| `t3-sync/t3-sync` | **Same providers on every T3 Code box** 🔁: pushes the Tina, Antigravity and Kimi launchers, Tina's opencode config and the entries in `t3-sync/providers.json` to all boxes over SSH. `--check` only shows differences, box names limit the run. Other providers, preferences and favorites stay as they are, `settings.json` is backed up first, and T3 reloads it without a restart. Kimi still needs one `kimi login` per box because its login rotates |
| `t3-tina.sh` + `t3-tina-slim.py` | Tina through aigate (`tina:Nano`, low thinking, 128K context; `tina:Tina` is the Qwen4 fallback). The slimmer runs beside each session on a loopback port and cuts T3's ~30K tokens of tool text to ~2K, because a local model needs minutes to read them |
| `t3-antigravity/agy` | The real `agy` CLI for T3's Antigravity driver; fetches a missing Google login from the vault, and only `agy` ever uses it |
| `aigate-ultra.sh` | **Top-plan terminal commands**, one script dispatched on its name (`install.sh` symlinks them into `~/.local/bin`): `qwen-ultra` (real qwen, `qwen3.8-max`, yolo like the `qwen` zsh fn), `kimi-ultra` (real kimi on the Kimi Code plan from `kimi login`, K3, `--auto` when interactive), `amber-ultra` (real opencode as Amber Sinclair, her one model only: uncensored `x-ai/grok-4.6` on OpenRouter, vault `openrouter`; `AMBER_MODEL=x-ai/grok-4.7` swaps it). Vault keys (`qwen-tokenplan`, `openrouter`) → 600 cache, passed by env only. Gemini CLI only speaks Google's API, so there is no `gemini-ultra` |
| `hydrate.sh` | MCP-key hydration — vault → `~/.claude/aigate/mcp-keys.env` so `${BRAVE_API_KEY}`-style MCP configs resolve at launch; **merges** partial fetches (a blip never wipes cached keys); `ai` **foreground-freshens** when missing/stale (>12h) so *this* launch gets keys |
| `prompt-hook.sh` | Claude Code `UserPromptSubmit` hook → **re-evaluates the current account every turn** (parks it fleet-wide the instant it's exhausted) + logs the prompt; backgrounded & **stdio-detached** = does not block the prompt turn |
| `statusline-feed.sh` | statusline badge (account · wk %) → also feeds real usage back |
| `test-switching.sh` | end-to-end switching test (below) |

### `/add-key` — teach every Claude to use the key vault

The repo includes a Claude Code **skill** at [`.claude/skills/add-key/`](.claude/skills/add-key/SKILL.md). Any Claude working in this repo (or with the skill synced into `~/.claude/skills/`) can type **`/add-key`** to vault a provider key and fetch it back to *use* it — no hardcoded secrets:

```text
/add-key        → store an OpenAI/fal/Gemini/… key, list what's vaulted,
                  or pull a key at runtime (GET /api/keys/:provider)
```

It knows the auth flow (source `~/.claude/aigate/env`), the 67-provider catalog, and the add / list / fetch / rotate routes. Distribute it fleet-wide by dropping it in `~/.claude/skills/` on each box — every Claude then knows how to reach the vault.

> [!TIP]
> **"Unable to connect to API"?** A stale `ANTHROPIC_BASE_URL` silently hijacks
> every request. The Claude route unsets the env var and **preflight-warns** when
> `~/.claude/settings*.json` carries one — strip the key where it points.

### `ai kimi` — Kimi K3 via aigate

Kimi K3 ("Kimi for Coding") has an Anthropic-compatible API endpoint. To run the official `claude` binary against Kimi:

```bash
ai kimi [claude args...]
ai kimi -p "explain this repo"
```

**How it works:** `ai` dispatches `kimi` to `aigate-kimi.sh`, which fetches your vaulted `sk-kimi` key from aigate, points `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN` at Kimi's endpoint, maps every model tier to Kimi, and runs the real `claude` binary. The architecture stays a **selector** — your own key, the real binary, never a proxy relaying requests through aigate. Kimi has no Claude OAuth account, so this bypasses the multi-account warden entirely.

**Setup:**

1. **Vault the Kimi key.** Use `/add-key` or curl:
   ```bash
   curl -X POST http://localhost:20200/api/keys \
     -H "Authorization: Bearer $AIGATE_TOKEN" -H 'content-type: application/json' \
     -d '{"provider":"kimi","key":"sk-…","label":"kimi-k3"}'
   ```
2. **Re-run the installer** on any box where you want `ai kimi`:
   ```bash
   AIGATE_URL='https://aigate.example.com' AIGATE_TOKEN='…' bash clients/install.sh
   ```
   The installer installs `aigate-run.sh`, `aigate-kimi.sh`, `aigate-codex.sh`, and `aigate-muse.sh` alongside `ai`.

**Env overrides** (optional):

- `CC_KIMI_MODEL` — default `k3` (the Kimi model to use)
- `CC_KIMI_FAST_MODEL` — default `kimi-for-coding-highspeed`
- `CC_KIMI_BASE_URL` — default `https://api.kimi.com/coding`

> [!WARNING]
> Kimi is an **unprovisioned experimental mode** of aigate. `ai kimi` is confirmed to *route* to `aigate-kimi.sh` (verified via a sandbox install), but the script has **no automated test coverage** and a live end-to-end Kimi completion has never been run. Treat the vault-fetch and cache paths as unexercised. Test before deploying to critical workloads.

---

## Verify account switching

`test-switching.sh` temporarily changes account availability and asserts that `ai -p` follows the selector, with a real Claude `PONG` at each step:

```bash
bash clients/test-switching.sh <defaultPick> <otherAccount>   # defaultPick = the ⭐ in `ai usage`
```

<details>
<summary><b>Verified run — Pi <code>twojeffs</code> → <code>aigate.shoemoney.ai</code> (2026-07-08)</b></summary>

| State | Expected | Picked | `ai -p` |
|---|---|---|---|
| both enabled | shoemoney (1% vs 19%) | **shoemoney** | `PONG` |
| shoemoney disabled | personal | **personal** | `PONG` |
| personal disabled | shoemoney | **shoemoney** | `PONG` |
| both enabled | shoemoney | **shoemoney** | `PONG` |

Every switch landed in `access_log` (`select`/`ok`) + `request_log`. Full test
matrix in **[docs/TESTING.md](docs/TESTING.md)**.
</details>

---

## Spend

What the work is worth, per account, model, project, host and day. aigate stores **counts and a list-price estimate, never content**: the server rejects any event carrying prompt, completion, message or tool fields (`400 content fields are not accepted`).

```mermaid
flowchart LR
  T["Claude Code transcripts<br/>Codex rollouts"] --> C["aigate-spend<br/>(per-host collector, every 15 min)"]
  C -->|"POST /api/spend/events"| E["usage_events<br/>(priced at ingest)"]
  H["prompt hook + aigate-codex.sh<br/>(session / lease to account)"] -->|"POST /api/spend/sessions"| E
  E -->|"GET /api/spend"| D["dashboard Spend section"]
```

### Three dollar figures, never summed

| Figure | Dashboard label | What it is |
|---|---|---|
| Subscription traffic | **API-equivalent value** | Anthropic and OpenAI traffic from a known aigate account, at list price. It is what the usage would cost on the API, **not money paid**. |
| API-key traffic | **Spend (API keys, est.)** | Every other provider, estimated at list price. |
| Unattributed | **Unknown plan** | Anthropic or OpenAI traffic priced but not tied to an account. Never guessed. |

Tokens are four separate buckets (input, output, cache read, cache write) with no composite "tokens" number, because a sum is about 95% cache read and means nothing as cost, context or throughput. These rules came out of the [thirteen-tokens council post](blog/2026-08-21-thirteen-tokens.md).

### Collection

- **Collector.** `clients/aigate-spend.js` tails Claude Code transcripts (`~/.claude/projects`) and Codex rollouts (`~/.codex`) with a per-file byte-offset cursor (`~/.claude/aigate/spend-cursor.json`) and posts batches of events. The first run reads the last 7 days; `--backfill` reads everything still on disk. `--help` lists every flag and `AIGATE_SPEND_*` env var.
- **Dedupe.** The server keeps `UNIQUE(source, source_event_id)`. Ids are the Claude `message.id` and `<rollout-uuid>:tc:<n>` for Codex token counts, so re-posting or overlapping backfills are safe.
- **Proxy usage.** Completed Claude pool responses contribute measured usage to the same ledger, using the same `claude_code` message ID as the transcript collector. The selected account supplies trusted subscription attribution. Incomplete or unsupported usage observations remain unknown; capture still retains the raw exchange.
- **Install.** `clients/install.sh` installs the collector and schedules it every 15 minutes: launchd agent `ai.shoemoney.aigate-spend` on macOS, systemd user timer `aigate-spend.timer` on Linux, with a crontab line if there is no systemd. It needs Node 24 or newer and says so when none is found. Rolled out with `clients/fleet-push.sh` to the laptop and the four Macs (hueb, reek, wick, amber), each reporting under its own host in `GET /api/spend/collectors`; the Pi swarm has no transcripts and no Node 24, so it runs none.
- **Attribution.** The prompt hook records which account a Claude session belongs to, and `aigate-codex.sh` leases a `CODEX_HOME` to an account. Events with no mapping stay `unknown`; a mapping that arrives later re-resolves earlier events.
- **Old history.** Claude Code deletes transcripts after `cleanupPeriodDays` (14 on this setup) and Codex rollouts age out too, so older history was imported once from otari's database with `node scripts/spend-import-otari.js` (`--dry-run`, `--before`, `--since`, `--source`). It reuses the same event ids, so overlap with the collector dedupes.
- **Other tools.** opencode, muse, hermes, qwen, kimi and gemini have no aigate collector; their usage is imported from otari (all history, then hourly on the laptop via launchd `ai.shoemoney.aigate-spend-otari` running `scripts/spend-import-otari.js --source opencode,muse,hermes,qwen,kimi,gemini --since-hours 6`). They are never attributed to an account and bill as API-key spend.
- **Smoke test.** `scripts/spend-smoke.sh` posts a 3-event batch twice (accepted, then duplicate), posts a session mapping and round-trips `GET /api/spend` against a live instance.

### Pricing

Rates live in `src/spend-prices.json` (dated, sourced) and are seeded into the `spend_prices` table on first boot. Each event is priced once at ingest, in integer micro-dollars, rounded half-up once per event, using the newest row whose `effective_from` is not after the event time. Exact model names beat prefix matches; an unknown model is left unpriced and listed under `unpriced_models`, never guessed.

- Cache conventions differ per provider: Anthropic counts cache tokens beside input, OpenAI counts them inside input. A meter with no rate bills as fresh input, never as a discount.
- Effective-dated rates can include long-context and cache tiers. Imported catalog tiers retain each meter's rate across later thresholds.
- **Kimi** (coding-plan subscription, provider `moonshot`) is deliberately unpriced.
- `stealth/space-bunny-alpha` has no published rate; it is an operator-set price at 1/5 of `claude-opus-5-5`.
- Add or correct a rate with `PUT /api/spend/prices` (a newer `effective_from`), then `POST /api/spend/reprice` to fill events that were unpriced.

The **Pricing** dashboard adds searchable catalog models, current input/output rates, effective-date charts, cache tiers, source snapshots and original model keys. Missing rates and unsupported units stay unpriced. Baseline rows are labeled `seed`; manual and imported rows retain their own provenance. Existing seed dates remain in effect, so an early event priced from a seed is not evidence of an Otari historical rate.

Import Otari pricing before its usage history. Both scripts open the source database read-only and include committed WAL rows; neither imports credentials or request content. With the administrator environment sourced:

```bash
node scripts/spend-import-otari-prices.js --db /path/to/otari.db --dry-run
node scripts/spend-import-otari-prices.js --db /path/to/otari.db --preview
node scripts/spend-import-otari-prices.js --db /path/to/otari.db
node scripts/spend-import-otari.js --db /path/to/otari.db --dry-run
node scripts/spend-import-otari.js --db /path/to/otari.db
```

Pricing `--dry-run` normalizes locally without HTTP writes; `--preview` asks the server to report conflicts without accepting rows. Omitting both accepts the import. Repeat imports dedupe, and conflicting rates are reported rather than overwriting manual prices. Catalog snapshots begin at their recorded acceptance time; explicit historical versions keep their original effective dates. No current rate is backdated to fill a gap. Existing settled event costs are retained. Otari's reported source cost and pricing reference are stored separately from AIGate's computed value; subscription API-equivalent value is never reported as actual cash paid.

### Reconciliation

Checked against otari: Codex token counts match exactly on every day from 2026-10-03 to 2026-10-06; Claude token counts match exactly on 2026-10-06 and Claude event counts match per day from 2026-09-24 (the oldest transcripts still on disk). Claude dollars run about 2.6% below otari. A long-context tier that otari applies and aigate does not model is the likely cause, but that is **unverified**.

### Retention

Events older than `AIGATE_SPEND_RETENTION_DAYS` (default `400`, `0` keeps everything) are pruned during the daily snapshot. `GET /api/spend` rejects ranges over 400 days.

### Endpoints

All `/api/spend*` routes require the bearer token.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/spend?from=&to=&bucket=&group=&top=&account=&source=&host=` | the read model: `totals`, `groups`, `series`, `collectors`, `prices_count`. `from`/`to` take ISO dates (default last 7 days); `bucket` is `day` or `hour` (hour needs 14 days or less); `group` is `account`, `model`, `project`, `host`, `source` or `billing` (default `account`); `top` is 1-20 (default 8), the rest fold into an `other` row. `host` is matched the way collectors report it (case-insensitive, first dot-label, so `MBP.local` = `mbp`). Bad parameters are `400`. |
| `POST` | `/api/spend/events` | `{source, host, events[]}` collector batch (max 1000 events, `source` is `claude_code` or `codex` (attributable), or one of the import-only `opencode`, `muse`, `hermes`, `qwen`, `kimi`, `gemini` (never attributed)); replies `{accepted, duplicate, unpriced, ...}` and the whole batch is rejected on any invalid event |
| `GET` / `POST` | `/api/spend/sessions` | list session-to-account mappings (`?limit=`, default 100, max 1000) / upsert them; late mappings re-resolve earlier events |
| `GET` | `/api/spend/collectors` | per host and source: last post, counts, `collector_version`, `age_s` |
| `GET` / `PUT` | `/api/spend/prices` | list the price table / add a dated row (`409` if that provider, model and `effective_from` already exist) |
| `GET` | `/api/spend/catalog?provider=&q=&as_of=&limit=&cursor=` | searchable model metadata and rates as of an ISO timestamp; returns `items`, `total` and `next_cursor` |
| `GET` | `/api/spend/catalog/history?provider=&model=` | effective-dated versions and snapshot provenance for a model |
| `POST` | `/api/spend/catalog/import` | accept normalized Otari metadata and dated prices, or report a `dry_run`; preserves conflicting rates |
| `POST` | `/api/spend/reprice` | re-price stored events; body `{only_unpriced?, from?, to?, provider?, model?}`, `only_unpriced` defaults to true |

### Dashboard

The **Spend** section loads on boot and every 5 minutes. It shows 24h / 7d / 30d ranges, a group selector, the figures above, the four token buckets, a value-and-spend chart and table, and a data-quality strip: collector freshness, unpriced models and unattributed events are always surfaced. It shows an explicit "unavailable" state instead of zeros when the endpoint errors.

The **Firewall** tab manages application access without a restart. Add individual IPv4/IPv6 addresses or CIDR ranges, label the rules, and save. The editor shows the client address Aigate actually observes, keeps drafts when a save fails, and rejects a change that would block the administrator making it. See [application firewall](#application-firewall) for persistence, proxy handling and local recovery.

---

## API reference

Use `Authorization: Bearer $AIGATE_TOKEN` for machine clients. The dashboard uses its signed session cookie. Health checks, the session probe, and login/logout do not require a bearer; network restrictions still apply.

The transparent relay uses a preset proxy-only key or a separately registered client key instead of the administrator bearer. Its credential, client-binding, and complete-traffic APIs are documented in the [transparent proxy guide](docs/TRANSPARENT-PROXY.md#administrative-endpoints).

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/firewall` | Administrator/session-only saved policy, revision and observed client/peer addresses. |
| `PUT` | `/api/firewall` | Administrator/session-only atomic policy replacement: `{revision, enabled, rules:[{cidr,label}]}`. Returns the normalized policy. Invalid input is 400; stale revision or self-lockout is 409. |
| `GET` | `/health` · `/healthz` | **unauthenticated** DB-backed liveness — `{ok, uptime_s, accounts, selectable}` (Claude pool only) plus observability numbers `poll_age_s, backup_age_s, poll_ok, poll_failed` + a `parked` / `reauth` / `disabled` / `over_cutoff` tally and the Codex counters `codex_accounts, codex_selectable, codex_reauth, codex_poll_age_s, codex_refresh_unknown`. The pre-codex fields (`accounts`, `selectable`, `poll_age_s`, `parked`, `reauth`, `disabled`, `over_cutoff`) describe **Claude only** (all numbers, no secrets; autoheal reads only the status) (generic 503 if the DB is wedged) |
| `GET` | `/api/session` | Public session state: `{authenticated, passwordEnabled}`; no vault contents |
| `GET` | `/api/select?host=&exclude=a,b&kind=&dry=` | best account + credential (logs access w/ IP); `exclude` skips accounts on retry. `kind=claude` (default) returns `{account, setup_token, five_hour_pct, seven_day_pct, five_hour_reset, seven_day_reset}`; `kind=codex` returns `{account, kind, auth_json, plan, token_exp, …usage}` after a late refresh if due. `dry=1` returns `{account, kind, dry, plan, …usage}` with **no credential**, audited as `select-dry`. `503` with a tally when nothing has headroom; `400` on an unknown `kind` |
| `GET` | `/api/codex/auth?account_id=&host=` | **keeper read**: the vault's current Codex `auth_json` for that ChatGPT account id plus `last_refresh, token_exp, reauth_needed, disabled`; never picks, refreshes, or parks; `400` without `account_id`, `404` unknown (audited `codex-keep`) |
| `POST` | `/api/codex/sync` | `{auth_json}` — adopt a client's newer Codex login into the vault; replies `{ok, applied, reason}` (`404` unknown `account_id`, `400` without `last_refresh`). See [Codex accounts](#codex-chatgpt-accounts) |
| `GET` / `POST` | `/api/accounts` | list (usage, `kind`, `plan`, `token_exp`, **no credentials**) / add Claude `{account, setup_token, label}` or Codex `{kind:"codex", account, auth_json, label}` |
| `GET` | `/api/usage` · `/api/usage/claude` · `/api/usage/codex` | human-readable usage grouped by provider: per account `status` (`ok` · `at_limit` · `token_expired` (Codex) · `parked` · `reauth_needed` · `refresh_unknown` · `disabled`), `five_hour` / `seven_day` `{pct, resets_in: "3d 4h", resets_at}` (Pro Codex `five_hour` is `null`), `usage_age_s`; **no credentials**; `404` on an unknown provider |
| `DELETE` | `/api/accounts/:name` | remove |
| `PATCH` | `/api/accounts/:name` | rename / relabel (the dashboard's per-card edit pill) — body `{account?, label?, cap_pct?}`, at least one required. `cap_pct` is an integer `1..100` (or `null` to clear) — see *Per-account usage cap*; anything else is `400` (audited `account-cap`). The label lives on the account row, so a rename keeps it and never touches the encrypted token. `400` when nothing to update or the new name is empty / contains spaces or slashes; `404` unknown account; `409` when the new name already exists or a Codex refresh is in flight for the old one; `413` oversized body; replies `{ok, account, label, cap_pct}` (audited `account-rename`) |
| `POST` | `/api/accounts/:name/disabled` | `{disabled: true/false}` — a real JSON boolean; anything else is `400` and the row is unchanged |
| `POST` | `/api/accounts/:name/refresh` | **live re-poll** ONE account's real headroom right now (not the 10-min cache) → `{account, five, seven, alive, maxed}` (Codex accounts poll `wham/usage`; `?force=1` first clears a Codex `refresh_unknown` halt); 404 on unknown account, 502 on a poll failure |
| `POST` | `/api/events/usage` | set an account's 5h/7d % — the **client statusline-feed** path (the server-side poller writes usage straight to the DB); an omitted or non-numeric window keeps its stored value, a number outside 0–100 is `400`; **404 on unknown account** |
| `POST` | `/api/events/limit` | `{account, minutes?}` — **TTL-park** an over-limit account (default **15m**, `minutes` clamped 1–360; real usage untouched, auto-unparks when the TTL passes); **404 on unknown account** |
| `POST` | `/api/events/prompt` | log a prompt `{account, host, cwd, model, prompt}` |
| `POST` | `/api/prompt` | **feature-flagged (`AIGATE_PROMPT_API=1`, otherwise `404`) · `Authorization: Bearer $AIGATE_TOKEN` only (dashboard cookie and `x-api-key` get `401`).** `{role, prompt, system?, timeout_s?}` runs ONE prompt through the **official `claude`/`codex` binary** on a vaulted account and returns `{ok, role, engine, model, served_model, account, text, usage:{input_tokens, output_tokens}, duration_ms}` (`served_model` is `null` for Codex: no event names it). Roles: `plan`/`orchestrate` → `fable`, `review` → `opus`, `code` → `sonnet`, `docs` → `haiku` (aliases, so the CLI resolves "latest"), `gpt` → Codex `gpt-6.1-sol` at `service_tier=priority`; any other body field, a raw `model` included, is `400`. `prompt` 1–100000 chars, `system` ≤ 20000, `timeout_s` 5–600 (default 120). The prompt is sent on the binary's stdin, never argv. Status codes: `400` bad input / unknown role (lists valid roles) · `401` not the admin bearer · `413` body over 1MB · `429` + `Retry-After` over `AIGATE_PROMPT_CONCURRENCY`, or that Codex account already has a run · `500` internal error / run-dir parent not private · `502` binary failed, output over 16MB, or **tool use detected** (Codex emitted any item other than message/reasoning/error; text discarded) · `503` binary really missing, no account with headroom, account rate-limited (parked 15m), or the Codex login could not be refreshed for the run · `504` timed out (process group killed). A client disconnect kills a Claude run; a Codex run always finishes and syncs its rotated login. See [COMPLIANCE.md](COMPLIANCE.md#-the-prompt-api) |
| `GET` | `/api/models` | same flag and auth: the active role → model map and where it was loaded from (`src/models.json`, or `models.json` beside `AIGATE_DB` when present and valid), plus `codex_surface` `{disable, still_on}`: the Codex features the runner switches off and the ones that stay effectively on anyway |
| `GET` | `/api/providers` | the 67-provider catalog (id, name, key prefix, base URL) |
| `GET` / `POST` | `/api/keys` | list (**no secrets**, `first8…last4#hash8` hints (`hash8` = first 8 hex of the full key's SHA-256; upsert and `?exclude=` match the whole hint string), `stale` flag) / add `{provider, key, label}` — **sanitized**: trims + un-quotes, **400** on `export`/`NAME=` pastes, provider lowercased, non-fatal `warning` for uncataloged providers **or a key that doesn't match the catalog prefix** |
| `POST` | `/api/keys/import` | **bulk import** `[{provider,key,label}]` (or `{keys:[…]}`) — one result row per key so a bad entry doesn't sink the batch (max 200) |
| `GET` | `/api/keys/:provider?exclude=` | newest working key for a provider (audited; name normalized — `BRAVE ` finds `brave`); `exclude=<hint>` skips a just-failed key and serves the next |
| `POST` | `/api/keys/:id/refresh` | **liveness probe** ONE key (oaiCompat: `GET <base>/models`; anthropic: 1-token `POST /v1/messages`) → flips `status` working/dead; 200 `{checked:false}` for providers with no probe |
| `DELETE` | `/api/keys/:id` | remove a provider key |
| `GET` | `/api/metrics` | **Prometheus** text (bearer-gated) — `aigate_selectable`, `aigate_accounts_*`, `aigate_poll_ok/failed`, `aigate_provider_keys_working/dead`, … |
| `GET` | `/api/logs?limit=` · `/api/stats` | prompt log · dashboard rollups |
| `GET` | `/api/access?limit=` | **audit trail** — every handout, mutation & key-fetch (account · host · IP · action · result; **no secrets**) for post-incident review; `limit` default 100, capped **1000** |
| `POST` | `/api/login` · `/api/logout` | **dashboard password auth** (requires `AIGATE_DASHBOARD_PASSWORD`) — `login {password}` → signed HttpOnly `aigate_sess` cookie (`SameSite=Strict`; `Secure` only when served through HTTPS, so plain-HTTP LAN login works), `logout` clears it; pre-auth but **throttled** (`429` after too many fails; loopback exempt) |
| `GET` / `POST` | `/api/board` | **kanban board — internal/unstable** — `GET` list cards · `POST {title,prompt,cwd,model,effort,host}` create (prompt required, `effort` low/medium/high/max) |
| `GET` | `/api/board/hosts` · `/api/board/workers` | **internal/unstable** — live worker hosts for the create-modal picker · full roster `{worker,host,cardId,activity,ageMs,idle}` (prunes >5 min, live <60s) |
| `POST` | `/api/board/activity` · `/api/board/claim` · `/api/board/reorder` | **internal/unstable** — `activity {worker,host,cardId,activity}` heartbeat · `claim {host,worker}` atomically claim next todo (`204` if none) · `reorder {ids:[]}` drag-reorder |
| `POST` / `PATCH` / `DELETE` | `/api/board/:id/*` | **internal/unstable** — `POST /result {ok,result,error,session_id}` (append turn, flip done/error) · `POST /followup {prompt}` re-queue · `POST /retry` · `PATCH {title,position}` rename/reorder (prompt immutable) · `DELETE` remove |
| `GET` | `/api/capabilities` | read-only **registry slice** — per-provider **key counts**, Claude **selectability**, configured **cutoff**, and server **version**; a machine-readable "what can I reach?" for agents (**never secrets**) |
| `GET` / `POST` / `PUT` | `/api/spend*` | **usage and spend ledger** (events, sessions, collectors, prices, reprice, and the `GET /api/spend` read model). Counts and list-price estimates only, never content. See [Spend](#spend) |
| `WS` | `/ws` | live event stream — auth via the **`bearer.<token>` WebSocket subprotocol** (token never lands in URL/access logs; a `?token=` query param is **ignored** — header/subprotocol only) |
| `GET` | `/v1/models` | Available model aliases and providers with working vaulted keys; Anthropic and OpenAI listing fields |
| `POST` | `/v1/messages` | **Anthropic Messages-protocol proxy — API-key providers only** (`openrouter` / `kimi` / `muse` / `qwen` / `anthropic`). Auth also accepts `x-api-key` (the shape the real `claude` binary sends with `ANTHROPIC_API_KEY`). See below. |
| `POST` | `/v1/chat/completions` · `/v1/responses` | **OpenAI-scheme proxy — same vaulted-key machinery on the OAI wire** (`openai` / `openrouter` / `qwencloud` / `groq` / `deepseek` / `xai` / `together` / `fireworks` / `venice` / `perplexity` / `tina`). `chat/completions` for opencode & OAI clients, `responses` for codex ≥0.96 (chat support was removed upstream). See below. |

---

### `/v1/messages` — point the real `claude` binary at a vaulted API key

Set `ANTHROPIC_BASE_URL=http://<aigate>/v1` and `ANTHROPIC_AUTH_TOKEN=$AIGATE_TOKEN` to send the official `claude` binary's requests through the API-key proxy. AIGate injects the provider key server-side, keeping it out of the client's configuration. This route uses `provider_keys`; Claude subscription tokens remain on the separate [account-selection path](#credential-boundaries).

- **Routing** — `kimi:kimi-k3` (explicit `provider:model`) wins outright. A bare `claude-*` model maps through `AIGATE_PROXY_MAIN` / `AIGATE_PROXY_SMALL` (haiku-shaped names → `SMALL`) so the binary's background title-gen/compaction calls don't 404 on a tier nobody picked; no alias set → falls back to a vaulted real `anthropic` key, model unchanged. Otherwise a `/` in the model → `openrouter`, a `kimi` prefix → `kimi`, a `muse` prefix → `muse` (api.meta.ai), a bare `qwen*` name → `qwen` (dashscope claude-code-proxy — keys vault under `qwencloud`, and `role:"system"` messages are rewritten to `user` because its pydantic gate 500s on them), anything else → `openrouter`.
- **Claude OAuth never flows through this — structurally.** The proxy reads only `provider_keys`, never `accounts`. A `sk-ant-oat…` setup-token is refused at store-time (`POST /api/keys` 400s it — vault it as an account instead) *and* at fetch-time (a poisoned row is skipped + audited, next key tried).
- A dead/401ing key flips `status='dead'` and the next ranked key is tried once; `429` passes through verbatim (client owns backoff); streaming is piped chunk-by-chunk both ways, never buffered.
- `GET /v1/models` lists the configured aliases + any provider with a working vaulted key. Entries carry BOTH the Anthropic (`type`/`display_name`) and OpenAI (`object`/`created`/`owned_by`) fields, so one listing serves both client schemes; a provider vaulted for both appears exactly once.

### `/v1/chat/completions` + `/v1/responses` — codex, opencode, any OAI client

Same posture on the OpenAI wire: point the client at `http://<aigate>/v1` with the vault bearer as its API key and the request rides the newest working key vaulted for the routed provider — failover, dead-key flips, audit rows, and unbuffered SSE are identical to `/v1/messages`, only the envelopes are OpenAI-shaped (`{error:{message,type,code}}`).

- **Routing** — `provider:model` wins; a `/` in the name is an explicit openrouter id (`openai/gpt-5` stays an openrouter call). Bare names: `gpt-*`/`o1-9*`/`codex-*` → `openai`, `qwen*` → `qwencloud` (dashscope compatible-mode), `deepseek*` → `deepseek`, `grok*`/`xai*` → `xai`, `sonar*`/`pplx*` → `perplexity`, anything else → `openrouter`. `tina:<id>` goes to the LAN model server (oMLX on wick), which needs a vault entry named `tina` holding any placeholder value. Bases are env-overridable per provider as `AIGATE_OAI_UPSTREAM_<NAME>`.
- **codex** (≥0.96 — `wire_api = "chat"` was removed upstream, Responses is the only wire): custom provider with `base_url = "http://<aigate>/v1"`, `wire_api = "responses"`, and `env_key` pointing at a var holding the vault bearer (or `experimental_bearer_token`). Verified live: `openai/gpt-5` via openrouter's Responses endpoint → `pong`. A provider without a Responses endpoint just has its upstream 404 pass through — the honest signal.
- **opencode**: an `@ai-sdk/openai-compatible` provider with `baseURL: http://<aigate>/v1` and `apiKey: <vault bearer>` — verified live with `aigate/qwen3-coder-plus` → `pong`, audit row `qwencloud proxy qwen3-coder-plus→qwen3-coder-plus 200`.

## Configuration

| Env var | Default | Purpose |
|---|---|---|
| `AIGATE_TOKEN` | — *(required)* | administrator bearer; transparent relay clients use preset or separately registered proxy-only keys |
| `AIGATE_PROXY_TOKEN` / `AIGATE_PROXY_TOKEN_2` | *(empty = disabled)* | optional independent proxy-only keys for `/proxy/<provider>/...`; never grant administration or traffic-log access |
| `AIGATE_TRANSPARENT_UPSTREAM_<PROVIDER>` | provider catalog | optional trusted upstream origin/path prefix for a preset provider route |
| `AIGATE_TRANSPARENT_TIMEOUT_MS` | `300000` | API-key relay inactivity timeout (minimum `1000` ms); Claude pool overall request deadline across attempts (maximum one hour) |
| `AIGATE_DASHBOARD_PASSWORD` | *(empty = disabled)* | master password for browser access; empty leaves bearer authentication only |
| `AIGATE_ENCRYPTION_KEY` | — *(required)* | 32-byte hex (AES-256-GCM). `openssl rand -hex 32` |
| `PORT` / `HOST` | `20200` / `0.0.0.0` | bind |
| `AIGATE_DB` | `./data/aigate.db` | SQLite path |
| `AIGATE_HEADROOM_CUTOFF` | `95` | legacy selector cutoff; the Claude proxy pool instead requires positive remaining allowance in both windows |
| `AIGATE_POLL_MS` | `300000` | usage-poll interval (ms); `0` disables automatic polling. Claude checks use a captured minimal inference request and consume allowance |
| `AIGATE_CLAUDE_QUOTA_MAX_AGE_MS` | `600000` | maximum age of each Claude pool usage observation; unknown or stale windows are ineligible |
| `AIGATE_CLAUDE_USAGE_MODEL` | `claude-haiku-4-5-20251001` | minimal Claude usage-probe model (`max_tokens=1`) |
| `AIGATE_CLAUDE_MAX_ATTEMPTS` | `8` | Claude pool attempts per request, capped at 32; only confirmed quota admission refusals permit failover |
| `AIGATE_CLAUDE_REPLAY_MAX_BYTES` | `67108864` | per-request encrypted Claude replay capacity, capped at 1 GiB; active spools also share a 256 MiB cap |
| `AIGATE_WATCHDOG_MS` | `30000` | self-heal watchdog — pings the DB; exits→restart if wedged. `0` disables |
| `AIGATE_ALLOW_CIDR` | *(empty = initially disabled)* | Bootstrap-only Firewall rules for a database with no policy. IPv4/IPv6 addresses and CIDRs; saved application policy takes precedence. Loopback recovery remains allowed. |
| `AIGATE_TRUST_PROXY` | `0` | trust `X-Forwarded-For` for client IP — set `1` **only** behind a proxy you control (else the gate/audit see the proxy IP) |
| `AIGATE_PROXY_MAIN` | *(empty = passthrough to `anthropic`)* | `/v1/messages` alias for bare `claude-*` models, as `provider:model` (e.g. `kimi:kimi-k3`); a malformed or unknown-provider value is ignored |
| `AIGATE_PROXY_SMALL` | *(empty = passthrough to `anthropic`)* | same, for haiku-shaped `claude-*` names (the binary's background title-gen/compaction calls) |
| `AIGATE_PROXY_UPSTREAM_<NAME>` | `ANTHROPIC` `https://api.anthropic.com` · `KIMI` `https://api.kimi.com/coding` · `MUSE` `https://api.meta.ai` · `OPENROUTER` `https://openrouter.ai/api` · `QWEN` `https://dashscope-intl.aliyuncs.com/api/v2/apps/claude-code-proxy` | per-provider base URL override for the `/v1/messages` proxy; trailing slashes are stripped and the env is read on every request. The OpenAI-wire sibling is `AIGATE_OAI_UPSTREAM_<NAME>` |

<details>
<summary>Advanced env vars (tuning, auth, alerts)</summary>

| Env var | Default | Purpose |
|---|---|---|
| `AIGATE_SESSION_TTL_MS` | `315360000000` (~10y) | session cookie TTL — how long a dashboard password login stays valid. |
| `AIGATE_TRUSTED_PROXIES` | *(empty = any peer)* | comma-separated proxy IPs allowed to set `X-Forwarded-For`. Defense-in-depth over `TRUST_PROXY`; empty = honor XFF from any peer. |
| `AIGATE_KEY_POLL_MS` | `3600000` (1h) | provider-key liveness probe interval (ms); `GET <base>/models` or anthropic probe, flips `working`→`dead`. `0` disables. |
| `AIGATE_ALERT_WEBHOOK` | *(empty = disabled)* | outbound webhook URL (Slack/Discord/generic `{text}` JSON) — fires on 0 selectable, key went dead, backup failure. Fire-and-forget. |
| `AIGATE_AUTH_MAX_FAILS` | `10` | bad bearer attempts from one IP within window before 429 lock. Loopback exempt. |
| `AIGATE_AUTH_WINDOW_MS` | `60000` (60s) | window for counting `AUTH_MAX_FAILS`. |
| `AIGATE_AUTH_LOCK_MS` | `300000` (5m) | lock duration after `AUTH_MAX_FAILS` exceeded. |
| `AIGATE_CODEX_REFRESH_AHEAD_S` | `345600` (4d) | refresh a Codex access token only when it is this close to expiry (late on purpose, see [Codex accounts](#codex-chatgpt-accounts)) |
| `AIGATE_CODEX_USAGE_URL` | `https://chatgpt.com/backend-api/wham/usage` | Codex usage endpoint (override for tests) |
| `AIGATE_CODEX_TOKEN_URL` | `https://auth.openai.com/oauth/token` | official OAuth token endpoint used for refresh |
| `AIGATE_CODEX_CLIENT_ID` | the public Codex CLI app id | OAuth client id sent on refresh (the tokens were issued to it) |
| `AIGATE_CODEX_UA` | `aigate/<version> (codex-usage)` | user-agent for the usage poll (the refresh call sends none) |
| `AIGATE_CODEX_TOKEN_TIMEOUT_MS` | `60000` | timeout for the token call; generous because a refresh that was sent but timed out cannot be safely retried |
| `AIGATE_CODEX_LEDGER` | `<db dir>/codex-ledger.json` | path of the refresh ledger used by the restore guard |
| `AIGATE_SPEND_RETENTION_DAYS` | `400` | days of spend events (and session mappings) to keep; pruned during the daily snapshot. `0` keeps everything |
| `AIGATE_PROMPT_API` | `0` | set `1` to enable `POST /api/prompt` and `GET /api/models` (needs the official `claude`/`codex` binaries; the Docker image installs both) |
| `AIGATE_PROMPT_CONCURRENCY` | `2` | prompt runs in flight at once; more get `429` with `Retry-After`, no queue |
| `AIGATE_CLAUDE_BIN` · `AIGATE_CODEX_BIN` | `claude` · `codex` | binaries the prompt API spawns |
| `AIGATE_PROMPT_TMPDIR` | OS temp dir | root under which the server makes its private `0700` `aigate-prompt-<uid>/` parent and one `0700` dir per run; must be writable (leftovers from a crash are swept at boot) |
| `AIGATE_PROMPT_KILL_GRACE_MS` | `5000` | SIGTERM → SIGKILL grace when a run times out or its client disconnects |
| `AIGATE_VERSION` | *(empty = package.json)* | override served version string (`/health` + `/api/capabilities`); fleet tar-path deploy stamps the sha. |

See `.env.example` for the fully-commented list.

</details>

### Rotate the encryption key

[`scripts/rotate-key.js`](scripts/rotate-key.js) re-encrypts account tokens, provider keys, and the boot canary in one SQLite transaction. Stop the daemon and keep a consistent database backup, such as a completed snapshot from `data/backups/`, together with the old encryption key before rotating.

```bash
# The current key is read from .env or the environment.
NEW_KEY=$(openssl rand -hex 32)
node scripts/rotate-key.js "$NEW_KEY"
```

Replace the existing `AIGATE_ENCRYPTION_KEY` entry in `.env` with the new key, then restart the daemon. For Docker, recreate the service to load the changed environment:

```bash
docker compose up -d --force-recreate aigate
```

The script rolls back if re-encryption fails. Retain the old key with backups created before rotation; the new key will not decrypt those older snapshots. See the script header for the supported arguments.

---

## Roadmap

The vault, account selector, provider-key proxy, live dashboard, task board, and read-only capability registry are implemented. The following work remains on the roadmap:

| Planned work | Purpose |
|---|---|
| Per-model and per-key budgets with a latching breaker | Stop runaway spend when an enforced budget is reached. |
| A Redis hot layer | Support future routing and metering workloads. |
| Quota-aware, cost-first routing | Choose between included quota, prepaid capacity, and paid usage. |
| Account discovery and expanded agent capabilities | Make available services easier for agents to find and use. |

See [VISION.md](VISION.md) for the longer design direction. Budget-breaker behavior should not be assumed from the current usage dashboard.

## Rollback

> [!WARNING]
> Before rolling the server back to a **pre-codex** commit, delete or disable the codex rows first. Old `pickRanked` has no `kind` filter, so a Claude selection could hand out a ChatGPT `auth.json` as if it were a Claude setup token. Remove them with `DELETE /api/accounts/<name>` (or `POST /api/accounts/<name>/disabled`), and re-add them from `~/.codex/auth.json` after rolling forward. The extra columns and `codex-ledger.json` are harmless to old code.

## Security and operations

- Account tokens and provider keys are encrypted with AES-256-GCM at rest. Authenticated selector and key-fetch endpoints intentionally return credentials; list endpoints return metadata and hints.
- Credential handouts and mutations are audited with account/provider, host, IP, and timestamp. Audit history is pruned after 30 days.
- Prompt text is scrubbed for recognized secret patterns before storage and capped at 400 characters.
- Daily `VACUUM INTO` snapshots go to `data/backups/` with 14-day retention. These contain ciphertext; `.env` is not included. Keep the encryption key backed up separately.
- The boot canary detects an incorrect encryption key before serving vault requests. Health probes test the database, and selectable-account counts use the same query as selection.
- Keep real keys, tokens, and `.env` out of Git. Configure network restrictions and trusted proxies for your deployment.

### Application firewall

Open **Firewall** in the dashboard to edit allowed IP addresses and ranges. Rules accept a single address such as `192.168.1.33` or a subnet such as `192.168.1.0/24`, `100.64.0.0/10` or `fd7a:115c:a1e0::/48`. Hostnames, URLs, address/port pairs and malformed ranges are rejected. The policy supports up to 256 rules with optional labels of up to 120 characters.

The policy is stored in SQLite metadata and applies immediately to HTTP routes, transparent proxy requests, WebSocket upgrades and CONNECT. An enabled policy rejects addresses that do not match an allow rule; it cannot have an empty rule list. Saving closes dashboard WebSockets whose observed address is no longer permitted. HTTP requests already in progress may finish. Password/bearer authentication remains required, and proxy-only keys cannot read or change firewall settings.

`AIGATE_ALLOW_CIDR` initializes the first policy once. Subsequent restarts use the saved database policy, including an explicitly disabled policy, regardless of stale environment values. Invalid startup or stored policy fails closed. Disabling IP restrictions is an explicit dashboard action with confirmation; it permits network access while preserving endpoint authentication.

Each save includes the last loaded revision, so concurrent edits cannot silently overwrite one another. A save that excludes the requesting administrator's observed client IP is rejected. Local loopback is always permitted for health checks and recovery: an administrator with access to the host can manage `/api/firewall` through a local connection using the existing administrator credential. This does not bypass authentication.

Behind a reverse proxy, keep `AIGATE_TRUST_PROXY` and `AIGATE_TRUSTED_PROXIES` scoped to the actual ingress peer. Aigate uses the rightmost forwarded address supplied by that trusted proxy. Docker or Tailscale NAT can make an internal gateway appear as the client address; the editor exposes that observed address. Preserve only the exact transport peers your deployment needs. If the application's Firewall tab is intended to control access, an independent reverse-proxy allowlist must not prevent newly allowed clients from reaching Aigate.

### Content Security Policy

HTML responses use this policy:

```text
default-src 'self'
style-src 'self' 'unsafe-inline'
script-src 'self' 'unsafe-inline' 'unsafe-eval'
connect-src 'self' ws: wss:
img-src 'self' data:
frame-ancestors 'none'
```

The Vue full build compiles in-DOM templates at runtime, which requires `unsafe-eval`. Inline scripts and styles require `unsafe-inline`. Removing those exceptions would require precompiled templates and externalized application code. The server also sends `X-Frame-Options: DENY` and `X-Content-Type-Options: nosniff` for HTML.

## Development

```bash
npm start                     # daemon
node --watch src/server.js    # development reload
npm test                      # automated suite
```

Read [VISION.md](VISION.md) before proposing changes, preserve the separate credential sources for the Claude account pool and provider API-key routes, and include verification relevant to the change. [docs/TESTING.md](docs/TESTING.md) covers the test workflows.

## Thanks, Theo

This project is dedicated to **[Theo Browne](https://t3.gg)**. His enthusiasm for shipping, self-hosting, and caring about the craft helped shape the way this project gets built. If you found AIGate through his channel, welcome—and Theo, thank you.

[t3.gg](https://t3.gg) · [t3.chat](https://t3.chat) · [YouTube](https://youtube.com/@t3dotgg) · [@theo](https://x.com/theo) · [Create T3 App](https://create.t3.gg) · [UploadThing](https://uploadthing.com)

## License

[MIT](LICENSE) © shoemoney.

---

<div align="center">

<img src="public/assets/aigate-icon.svg" width="48" height="48" alt="">

**AIGate — Your AI. Your keys. Your control.**

[Interface](#screenshots) · [Installation](#quick-start) · [API](#api-reference) · [Configuration](#configuration)

</div>
