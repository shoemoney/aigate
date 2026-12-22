#!/usr/bin/env node
/**
 * aigate — safe multi-account Claude Code manager.
 *
 * A daemon that: stores account OAuth/setup-tokens encrypted at rest, hands the
 * best account (soonest weekly reset among those under the cutoff) to whoever asks (audited by IP),
 * ingests prompt + usage events from the fleet's Claude Code hooks, and streams
 * everything live over WebSocket to a dashboard.
 *
 * Subscription account selection hands a token to the official CLI directly.
 * Manually provisioned provider API credentials can also serve the transparent
 * HTTP proxy; that path captures complete encrypted application traffic.
 */
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { readFile } from 'node:fs/promises';
import { chmodSync, closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { basename, dirname, join, extname } from 'node:path';
import { hostname } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { WebSocketServer } from 'ws';
import { makeVault, rtHash, ledgerVerdict, tokenMatches, clientIp, safeStaticPath, tokenIsAlive, signSession, verifySession, parseCookie, decodeJwtPayload, normalizeCodexAuth, normalizeClaudeOauth, codexWindowSlot, resetsIn } from './lib.js';
import { PROVIDERS, PROVIDER_BY_ID, isKnownProvider } from './providers.js';
import { ensureSchema, seedIfNeeded, pruneOld, handleSpend, recordProxyUsage, validateSessions, upsertSessions } from './spend.js';
import { createTransparentProxy } from './transparent-proxy.js';
import { createClaudePool } from './claude-pool.js';
import { createFirewall, FirewallError } from './firewall.js';
import { createModelMap } from './models.js';
import { runPrompt, PromptError, codexSurface, sweepLeftovers } from './prompt-runner.js';

// ---- config -------------------------------------------------------------
try { process.loadEnvFile(); } catch { /* no .env, use real env */ }
// numeric envs must fatal on non-numeric non-empty (NaN → silent breakage like
// AIGATE_SESSION_TTL_MS=abc → NaN cookie always fails verifySession). Empty/unset
// still falls back to the default.
function envNum(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const t = String(raw).trim();
  if (t === '') return fallback;
  const n = Number(t);
  if (!Number.isFinite(n)) {
    console.error(`FATAL: ${name} must be a finite number — got ${JSON.stringify(raw)}`);
    process.exit(1);
  }
  return n;
}
const __dir = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(__dir, '..', 'public');
// AIGATE_VERSION (set by the fleet tar-path deploy) wins so a box stamps its real
// sha; fall back to package.json semver. Served by /health + /api/capabilities.
const VERSION = (process.env.AIGATE_VERSION || '').trim() || JSON.parse(readFileSync(join(__dir, '..', 'package.json'), 'utf8')).version;
const PORT = envNum('PORT', 20200);
const HOST = process.env.HOST || '0.0.0.0';
const TOKEN = process.env.AIGATE_TOKEN || '';
// Optional human-friendly master password for the dashboard. When set, a browser
// can POST it to /api/login and get a signed HttpOnly session cookie — so a person
// types a memorable password instead of pasting the raw bearer TOKEN, and the token
// never enters the browser. Empty = password login disabled (bearer only). The
// cookie is signed by TOKEN|PASSWORD, so rotating either invalidates live sessions.
const DASH_PW = process.env.AIGATE_DASHBOARD_PASSWORD || '';
const SESS_SECRET = TOKEN + '|' + DASH_PW;
const SESS_COOKIE = 'aigate_sess';
const SESS_TTL_MS = envNum('AIGATE_SESSION_TTL_MS', 3650 * 24 * 3600 * 1000);   // ~10y ("forever")
const DB_PATH = process.env.AIGATE_DB || join(__dir, '..', 'data', 'aigate.db');
const CUTOFF = envNum('AIGATE_HEADROOM_CUTOFF', 95);
const AUTH_MAX_FAILS = envNum('AIGATE_AUTH_MAX_FAILS', 10);
const AUTH_WINDOW_MS = envNum('AIGATE_AUTH_WINDOW_MS', 60000);
const AUTH_LOCK_MS = envNum('AIGATE_AUTH_LOCK_MS', 300000);
const POLL_MS = envNum('AIGATE_POLL_MS', 300000); // five-minute allowance observations
const KEY_POLL_MS = envNum('AIGATE_KEY_POLL_MS', 3600000); // 1h
const WATCHDOG_MS = envNum('AIGATE_WATCHDOG_MS', 30000);
// Bootstrap only: after first initialization the database policy, edited through
// the authenticated Firewall tab, is authoritative across process restarts.
const trustProxy = () => process.env.AIGATE_TRUST_PROXY === '1';
const trustedProxies = () => (process.env.AIGATE_TRUSTED_PROXIES || '').split(',').map((s) => s.trim()).filter(Boolean);
const ENC_KEY = (process.env.AIGATE_ENCRYPTION_KEY || '').trim();
// Optional outbound alert webhook (Slack/Discord/generic {text} JSON). Fires on the
// events an operator wants to hear about at 2am: selection outage, a provider key
// going dead, a failed backup. Empty = disabled. Fire-and-forget, never blocks a request.
const ALERT_WEBHOOK = (process.env.AIGATE_ALERT_WEBHOOK || '').trim();
// Codex (ChatGPT) upstreams — lazy getters (same pattern as PROXY_UPSTREAMS below) so a
// test can point usage + token at one fake server without a restart. The client id is the
// public Codex CLI OAuth app id; refreshing under it is a protocol requirement (the tokens
// were issued to that client), not spoofing — the refresh call sends no fake user-agent.
const CODEX = {
  usageUrl: () => process.env.AIGATE_CODEX_USAGE_URL || 'https://chatgpt.com/backend-api/wham/usage',
  tokenUrl: () => process.env.AIGATE_CODEX_TOKEN_URL || 'https://auth.openai.com/oauth/token',
  clientId: () => process.env.AIGATE_CODEX_CLIENT_ID || 'app_EMoamEEZ73f0CkXaXp7hrann',
  // Honest UA for the usage poll. Measured 2026-10-06: GET chatgpt.com/backend-api/wham/usage
  // with `aigate/<v> (codex-usage)` + ChatGPT-Account-Id answers 200 (no Cloudflare challenge),
  // so no codex_cli_rs impersonation is needed. If that ever 403s, AIGATE_CODEX_UA overrides it.
  ua: () => process.env.AIGATE_CODEX_UA || `aigate/${VERSION} (codex-usage)`,
  // a refresh whose request may have been SENT is unrecoverable if we time out early (the token
  // may already be spent), so give the token endpoint a generous window
  tokenTimeoutMs: () => envNum('AIGATE_CODEX_TOKEN_TIMEOUT_MS', 60000),
  // refresh LATE: every refresh rotates the token family and orphans long-lived holders
  // (the Codex desktop app), so only refresh when the access token is within this window of exp.
  // 4 days: every token aigate hands out then carries >=4 days, which is how long a holder's
  // keeper has to adopt a rotation before the holder would refresh on its own and revoke the family.
  refreshAheadS: () => envNum('AIGATE_CODEX_REFRESH_AHEAD_S', 345600),   // 4 days
};
const CLAUDE_OAUTH = {
  tokenUrl: () => process.env.AIGATE_CLAUDE_OAUTH_TOKEN_URL || 'https://platform.claude.com/v1/oauth/token',
  clientId: () => process.env.AIGATE_CLAUDE_OAUTH_CLIENT_ID || '9d1c250a-e61b-44d9-88ed-5944d1962f5e',
  refreshAheadMs: () => Math.max(0, envNum('AIGATE_CLAUDE_OAUTH_REFRESH_AHEAD_S', 3600)) * 1000,
  timeoutMs: () => envNum('AIGATE_CLAUDE_OAUTH_TOKEN_TIMEOUT_MS', 60000),
};
const clampLimit = (v) => { if (v == null || v === '') return 100; const n = Number(v); return Number.isFinite(n) ? Math.max(1, Math.min(Math.trunc(n), 1000)) : 100; };

// weak = empty / a known placeholder / under 16 chars — any of these boots the
// vault behind a GUESSABLE shared bearer that gates every OAuth token + provider key.
// (.env.example ships AIGATE_TOKEN empty, caught by !t; the string literal below stays
// as a guard against the old copy-pasted placeholder some deploys may still carry.)
const isWeakToken = (t) => !t || t === 'change-me-to-a-long-random-string' || t.length < 16;
if (isWeakToken(TOKEN)) {
  console.error('FATAL: set AIGATE_TOKEN to a strong random value — clients send it as Authorization: Bearer; generate: openssl rand -hex 24');
  process.exit(1);
}
if (!/^[0-9a-fA-F]{64}$/.test(ENC_KEY)) {
  console.error('FATAL: set AIGATE_ENCRYPTION_KEY to 32-byte hex (openssl rand -hex 32)');
  process.exit(1);
}
// CUTOFF gates every selection (pickRanked: max(usage) < CUTOFF). A non-numeric
// value → NaN → every `< NaN` is false → ZERO selectable accounts forever, an
// outage indistinguishable from "everyone's over quota". Validate like its
// load-bearing siblings above instead of trusting the env blindly.
if (!Number.isFinite(CUTOFF) || CUTOFF <= 0 || CUTOFF > 100) {
  console.error('FATAL: AIGATE_HEADROOM_CUTOFF must be a number in (0,100] — got', JSON.stringify(process.env.AIGATE_HEADROOM_CUTOFF));
  process.exit(1);
}
const { encrypt, decrypt } = makeVault(Buffer.from(ENC_KEY, 'hex'));

// ---- db -----------------------------------------------------------------
mkdirSync(dirname(DB_PATH), { recursive: true });
const BACKUP_DIR = join(dirname(DB_PATH), 'backups');

// Boot preflight: a malformed DB (hard power-off mid-write) would throw here
// uncaught → docker restart → same throw → a crash-loop self-heal can't fix,
// while a good snapshot sits in data/backups/. Quarantine the corrupt file(s),
// restore the newest backup, retry ONCE; anything else exits with the manual
// restore command instead of looping in the dark.
function openDb(path = DB_PATH) {
  const tryOpen = () => {
    const d = new DatabaseSync(path);
    try {
      if (d.prepare('PRAGMA quick_check').get().quick_check !== 'ok')
        throw new Error('quick_check failed: database corrupt');
      d.exec(`
        PRAGMA busy_timeout = 5000; -- 5s = Dockerfile HEALTHCHECK timeout: a lock outlasting it still fails /health honestly
        PRAGMA journal_mode = WAL;
        -- prod's SQLite lives on an HDD raidz2 pool whose ZFS txg syncs take 20-50s under NFS load
        -- (measured 2026-10-06: load avg 40, main thread in D state, /health 18-20s, container
        -- unhealthy). FULL fsyncs every commit and blocks node's single thread; NORMAL in WAL mode
        -- only syncs at checkpoint and stays corruption-safe — worst case a power loss drops the last
        -- few commits, and the poller rewrites usage every 10 min anyway.
        PRAGMA synchronous = NORMAL;
        CREATE TABLE IF NOT EXISTS accounts (
          account        TEXT PRIMARY KEY,
          token_enc      TEXT,
          label          TEXT DEFAULT '',
          five_hour_pct  REAL DEFAULT 0,
          seven_day_pct  REAL DEFAULT 0,
          usage_updated  TEXT,
          disabled       INTEGER NOT NULL DEFAULT 0,
          reauth_needed  INTEGER NOT NULL DEFAULT 0,
          parked_until   TEXT,
          created_at     TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE TABLE IF NOT EXISTS request_log (
          id       INTEGER PRIMARY KEY AUTOINCREMENT,
          ts       TEXT NOT NULL DEFAULT (datetime('now')),
          account  TEXT, host TEXT, ip TEXT, cwd TEXT, model TEXT,
          prompt   TEXT, tokens INTEGER
        );
        CREATE TABLE IF NOT EXISTS access_log (
          id       INTEGER PRIMARY KEY AUTOINCREMENT,
          ts       TEXT NOT NULL DEFAULT (datetime('now')),
          account  TEXT, host TEXT, ip TEXT, action TEXT, result TEXT
        );
        CREATE TABLE IF NOT EXISTS provider_keys (
          id           INTEGER PRIMARY KEY AUTOINCREMENT,
          provider     TEXT NOT NULL,
          label        TEXT DEFAULT '',
          key_enc      TEXT NOT NULL,
          key_hint     TEXT,
          status       TEXT DEFAULT 'working',
          last_checked TEXT,
          created_at   TEXT NOT NULL DEFAULT (datetime('now')),
          UNIQUE(provider, key_hint)
        );
        CREATE TABLE IF NOT EXISTS board_cards (
          id          INTEGER PRIMARY KEY AUTOINCREMENT,
          title       TEXT DEFAULT '',
          cwd         TEXT DEFAULT '',                -- directory the worker runs claude in
          model       TEXT DEFAULT '',                -- claude --model (blank = account default)
          effort      TEXT DEFAULT 'medium',          -- low | medium | high | max
          host        TEXT DEFAULT '',                -- target worker host ('' = any box may claim it)
          prompt      TEXT NOT NULL,                  -- the current/pending prompt to run
          status      TEXT NOT NULL DEFAULT 'todo',   -- todo | running | done | error
          turns       TEXT DEFAULT '[]',              -- JSON [{prompt,summary,ok,ts}] conversation thread
          session_id  TEXT,                           -- Claude Code session id for --resume (context continuity)
          worker      TEXT,
          error       TEXT,
          position    INTEGER DEFAULT 0,
          created_at  TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
          claimed_at  TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_board_status ON board_cards(status, position, id);
        CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
        CREATE TABLE IF NOT EXISTS agy_usage (account TEXT PRIMARY KEY, label TEXT, plan TEXT, windows TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (datetime('now')));
        CREATE INDEX IF NOT EXISTS idx_req_host ON request_log(host);
        CREATE INDEX IF NOT EXISTS idx_req_ts ON request_log(ts);
        DROP INDEX IF EXISTS idx_req_acct;
      `);
      return d;
    } catch (e) { try { d.close(); } catch { /* never opened */ } throw e; }
  };
  try { return tryOpen(); } catch (e) {
    if (!/malformed|not a database|corrupt/i.test(String(e && e.message))) throw e;
    const stamp = Date.now();
    for (const suf of ['', '-wal', '-shm'])
      if (existsSync(path + suf)) renameSync(path + suf, `${path}.corrupt-${stamp}${suf}`);
    const bak = existsSync(BACKUP_DIR)
      ? readdirSync(BACKUP_DIR).filter((f) => /^aigate-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort().at(-1)
      : undefined;
    if (bak) {
      console.error(`[db] CORRUPT vault (${e.message}) — quarantined to ${path}.corrupt-${stamp}, restoring backup ${bak}`);
      copyFileSync(join(BACKUP_DIR, bak), path);
      try {
        const d2 = tryOpen();
        // quick_check only proves it's a valid SQLite file — verify our CURRENT key still
        // decrypts the restored vault before trusting it, else we'd 'recover' into a vault
        // whose every token/key throws on decrypt (a silent, worse outage).
        const c = d2.prepare(`SELECT v FROM meta WHERE k='canary'`).get();
        if (c) decrypt(c.v);
        return d2;
      } catch (e2) { console.error('[db] restored backup failed to open/decrypt with the current key', e2); }
    } else console.error(`[db] CORRUPT vault (${e.message}) — quarantined to ${path}.corrupt-${stamp}, NO backup in ${BACKUP_DIR}`);
    console.error(`[db] manual restore: cp ${BACKUP_DIR}/aigate-<date>.db ${path}  then restart aigate`);
    process.exit(1);
  }
}
const db = openDb();
ensureSchema(db); seedIfNeeded(db);   // spend collector tables + one-time price seed (src/spend.js)

// key canary: fail LOUD at boot if ENC_KEY can't decrypt this vault, instead of
// decrypt() exploding deep inside /api/select later. First boot writes it.
const canary = db.prepare(`SELECT v FROM meta WHERE k='canary'`).get();
if (!canary) db.prepare(`INSERT INTO meta(k,v) VALUES('canary',?)`).run(encrypt('aigate-canary'));
else try { decrypt(canary.v); } catch {
  console.error('FATAL: AIGATE_ENCRYPTION_KEY does not match this vault — restore the original key/.env; a regenerated key CANNOT recover it');
  process.exit(1);
}
const firewall = createFirewall({ db, bootstrap: process.env.AIGATE_ALLOW_CIDR || '' });

// ponytail: the presence-check below is idempotent + crash-safe for ADD COLUMN ONLY.
// A future migration that also BACKFILLS data must gate the backfill on its OWN sentinel
// (e.g. a meta row): a crash between ADD COLUMN and the UPDATE leaves the column present,
// so the next boot's presence-check reads it as 'done' and the backfill never re-runs.
// migration: older DBs predate reauth_needed — add it if missing
if (!db.prepare(`PRAGMA table_info(accounts)`).all().some((c) => c.name === 'reauth_needed'))
  db.exec(`ALTER TABLE accounts ADD COLUMN reauth_needed INTEGER NOT NULL DEFAULT 0`);
// migration: park an over-limit account by TTL instead of clobbering its usage
if (!db.prepare(`PRAGMA table_info(accounts)`).all().some((c) => c.name === 'parked_until'))
  db.exec(`ALTER TABLE accounts ADD COLUMN parked_until TEXT`);
// migration: the 5h/7d rate-limit window RESET times (unix epoch seconds) straight from
// Anthropic's ratelimit-unified-{5h,7d}-reset headers, so the dashboard can show when
// each window rolls over. Nullable — unpolled accounts / older responses simply have none.
for (const col of ['five_hour_reset', 'seven_day_reset'])
  if (!db.prepare(`PRAGMA table_info(accounts)`).all().some((c) => c.name === col))
    db.exec(`ALTER TABLE accounts ADD COLUMN ${col} INTEGER`);
// migration: per-model weekly buckets (e.g. Claude Fable) reported via usage-scopes.
// Nullable — only Claude subscription accounts that expose the header have it.
for (const [col, ddl] of [['model_scope_pct', 'REAL'], ['model_scope_reset', 'INTEGER']])
  if (!db.prepare(`PRAGMA table_info(accounts)`).all().some((c) => c.name === col))
    db.exec(`ALTER TABLE accounts ADD COLUMN ${col} ${ddl}`);
// migration: Codex (ChatGPT) accounts share the table. kind partitions selection (every
// pickRanked caller names one); plan/token_exp/ext_id are non-secret facts for the dashboard
// and for refresh scheduling (token_exp = access-token exp, epoch s; ext_id = codex account_id).
// The Codex auth.json itself rides encrypted in token_enc, like a Claude setup-token.
// refresh_unknown: a token-endpoint call whose request may have been SENT failed without a
// verdict (timeout/reset/5xx) — the single-use refresh token may be spent, so auto-refresh halts.
for (const [col, ddl] of [['kind', `TEXT NOT NULL DEFAULT 'claude'`], ['plan', 'TEXT'], ['token_exp', 'INTEGER'], ['ext_id', 'TEXT'], ['refresh_unknown', 'INTEGER NOT NULL DEFAULT 0']])
  if (!db.prepare(`PRAGMA table_info(accounts)`).all().some((c) => c.name === col))
    db.exec(`ALTER TABLE accounts ADD COLUMN ${col} ${ddl}`);
// Full Claude login health is independent of the setup token and its selectability.
for (const [col, ddl] of [['oauth_attempted_at', 'INTEGER NOT NULL DEFAULT 0'], ['oauth_retry_at', 'INTEGER NOT NULL DEFAULT 0'], ['oauth_enc', 'TEXT'], ['oauth_expires_at', 'INTEGER'], ['oauth_refreshed_at', 'INTEGER'], ['oauth_reauth_needed', 'INTEGER NOT NULL DEFAULT 0'], ['oauth_refresh_unknown', 'INTEGER NOT NULL DEFAULT 0']])
  if (!db.prepare('PRAGMA table_info(accounts)').all().some((c) => c.name === col))
    db.exec(`ALTER TABLE accounts ADD COLUMN ${col} ${ddl}`);
// migration: optional per-account usage cap (percent). REPLACES the global CUTOFF for that one account
// (COALESCE(cap_pct, CUTOFF)); NULL = global behaviour.
if (!db.prepare(`PRAGMA table_info(accounts)`).all().some((c) => c.name === 'cap_pct'))
  db.exec(`ALTER TABLE accounts ADD COLUMN cap_pct INTEGER`);
// migration: per-account selection priority. Higher numbers are preferred after the unpolled sort.
if (!db.prepare(`PRAGMA table_info(accounts)`).all().some((c) => c.name === 'priority'))
  db.exec(`ALTER TABLE accounts ADD COLUMN priority INTEGER NOT NULL DEFAULT 0`);
// migration: board cards gained an optional target host (route a card to a specific worker box)
if (!db.prepare(`PRAGMA table_info(board_cards)`).all().some((c) => c.name === 'host'))
  db.exec(`ALTER TABLE board_cards ADD COLUMN host TEXT DEFAULT ''`);
// migration: hosts now stored short ('mbp', not 'mbp.shoemoney.ai') — one-time backfill of
// existing rows, gated on its own sentinel per the ADD-COLUMN-idempotency note above.
if (!db.prepare(`SELECT 1 FROM meta WHERE k='host_backfill_done'`).get()) {
  db.exec(`UPDATE request_log SET host = substr(host,1,instr(host,'.')-1) WHERE host LIKE '%.%'`);
  db.exec(`UPDATE access_log SET host = substr(host,1,instr(host,'.')-1) WHERE host LIKE '%.%'`);
  db.prepare(`INSERT INTO meta(k,v) VALUES('host_backfill_done','1')`).run();
}
// migration: key_hint was 8…4 and UNIQUE(provider,key_hint) — two distinct keys
// with same first8+last4 silently overwrote (1 row not 2). New hint is 8…4#hash8
// (hash of full key) so colliding prefixes get distinct rows. Backfill old rows
// that lack the hash suffix. Gated on its own sentinel per ADD-COLUMN note.
if (!db.prepare(`SELECT 1 FROM meta WHERE k='hint_backfill_done'`).get()) {
  try {
    for (const r of db.prepare(`SELECT id, key_enc, key_hint FROM provider_keys`).all()) {
      if (r.key_hint && r.key_hint.includes('#')) continue;
      let k; try { k = decrypt(r.key_enc); } catch { continue; }
      const nh = k.slice(0, 8) + '…' + k.slice(-4) + '#' + createHash('sha256').update(k).digest('hex').slice(0, 8);
      if (nh !== r.key_hint) db.prepare(`UPDATE provider_keys SET key_hint=? WHERE id=?`).run(nh, r.id);
    }
  } catch { /* best-effort — new inserts already use new hint */ }
  try { db.prepare(`INSERT INTO meta(k,v) VALUES('hint_backfill_done','1')`).run(); } catch { /* raced */ }
}

// A rotated single-use refresh token must survive power loss, so credential writes run at
// synchronous=FULL (single connection, synchronous call — nothing interleaves). NORMAL elsewhere.
function durably(fn) {
  db.exec('PRAGMA synchronous=FULL');
  try { return fn(); } finally { db.exec('PRAGMA synchronous=NORMAL'); }
}

// prepared once
const q = {
  // reauth_needed=0 on re-add: the recovery flow (setup-token → re-POST the fresh token) must
  // clear the poller's 401-flag NOW, else the account stays unselectable up to a full poll cycle.
  // parked_until/disabled are deliberately untouched — parking is usage-driven, disabling is manual.
  upsertAccount: db.prepare(`INSERT INTO accounts(account,token_enc,label,kind,plan,token_exp,ext_id,cap_pct,priority) VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(account) DO UPDATE SET token_enc=excluded.token_enc, label=excluded.label, reauth_needed=0,
      kind=excluded.kind, plan=excluded.plan, token_exp=excluded.token_exp, ext_id=excluded.ext_id, refresh_unknown=0,
      cap_pct=COALESCE(excluded.cap_pct, cap_pct), priority=COALESCE(excluded.priority, priority)`),
  // Setup intake can explicitly require a new name. The PRIMARY KEY arbitrates
  // this across processes; a preflight read alone would race another writer.
  insertAccount: db.prepare(`INSERT INTO accounts(account,token_enc,label,kind,plan,token_exp,ext_id,cap_pct,priority) VALUES(?,?,?,?,?,?,?,?,?)`),
  setCap: db.prepare(`UPDATE accounts SET cap_pct=? WHERE account=?`),
  // Google Antigravity quota: numbers pushed by a box that ran `agy usage` itself. aigate never holds the login.
  upsertAgy: db.prepare(`INSERT INTO agy_usage(account,label,plan,windows,updated_at) VALUES(?,?,?,?,datetime('now')) ON CONFLICT(account) DO UPDATE SET label=excluded.label,plan=excluded.plan,windows=excluded.windows,updated_at=excluded.updated_at`),
  listAgy: db.prepare(`SELECT account,label,plan,windows,updated_at,CAST(strftime('%s','now') AS INTEGER)-CAST(strftime('%s',updated_at) AS INTEGER) AS usage_age_s FROM agy_usage ORDER BY account`),
  delAgy: db.prepare(`DELETE FROM agy_usage WHERE account=?`),
  setPriority: db.prepare(`UPDATE accounts SET priority=? WHERE account=?`),
  // parked computed in the SAME clock domain as pickRanked — clients get a plain 0/1
  // instead of parsing a bare sqlite UTC string (no Z) in the right timezone.
  listAccounts: db.prepare(`SELECT (oauth_enc IS NOT NULL) AS has_full_login,oauth_expires_at,oauth_reauth_needed,oauth_refresh_unknown,account,label,kind,plan,cap_pct,priority,token_exp,ext_id,five_hour_pct,seven_day_pct,five_hour_reset,seven_day_reset,model_scope_pct,model_scope_reset,usage_updated,disabled,reauth_needed,refresh_unknown,parked_until,
    (parked_until IS NOT NULL AND parked_until > datetime('now')) AS parked,
    CAST(strftime('%s','now') - strftime('%s', usage_updated) AS INTEGER) AS usage_age_s,
    (token_enc IS NOT NULL) AS has_token FROM accounts ORDER BY account`),
  getToken: db.prepare(`SELECT token_enc,kind,priority FROM accounts WHERE account=?`),
  // full non-secret state + the ciphertext for ONE account (codex select/refresh/sync paths)
  getAcct: db.prepare(`SELECT account,kind,cap_pct,priority,token_enc,ext_id,plan,token_exp,reauth_needed,disabled,refresh_unknown,five_hour_pct,seven_day_pct,five_hour_reset,seven_day_reset,model_scope_pct,model_scope_reset FROM accounts WHERE account=?`),
  codexByExt: db.prepare(`SELECT account,token_enc FROM accounts WHERE kind='codex' AND ext_id=?`),
  codexKeep: db.prepare(`SELECT account,token_enc,token_exp,reauth_needed,disabled,refresh_unknown FROM accounts WHERE kind='codex' AND ext_id=?`),
  setRefreshUnknown: db.prepare(`UPDATE accounts SET refresh_unknown=? WHERE account=?`),
  // refresh persisted in ONE statement: tokens + exp together, or neither
  updCodexAuth: db.prepare(`UPDATE accounts SET token_enc=?, token_exp=?, plan=COALESCE(?,plan) WHERE account=?`),
  // sync from a client's own login: same write, but a fresh credential also clears reauth
  syncCodexAuth: db.prepare(`UPDATE accounts SET token_enc=?, token_exp=?, plan=COALESCE(?,plan), reauth_needed=0, refresh_unknown=0 WHERE account=?`),
  // EXPLICIT writes for all four window fields (no COALESCE): a window that vanished (Pro has
  // no 5h) must read 0/NULL, not freeze at its last value. Never touches reauth_needed: only a sync
  // or a re-add may clear it (a good usage read says nothing about the refresh token's health).
  updCodexUsage: db.prepare(`UPDATE accounts SET five_hour_pct=?, seven_day_pct=?, five_hour_reset=?, seven_day_reset=?,
    plan=COALESCE(?,plan), usage_updated=datetime('now') WHERE account=?`),
  delAccount: db.prepare(`DELETE FROM accounts WHERE account=? RETURNING label`),
  setDisabled: db.prepare(`UPDATE accounts SET disabled=? WHERE account=?`),
  setReauth: db.prepare(`UPDATE accounts SET reauth_needed=? WHERE account=?`),
  // rename/relabel for the dashboard edit pill: getAccount reads the row first (existence
  // + current label) so PATCH can change name, label, or both — the label SURVIVES a
  // rename because updateAccount writes it back in the same statement (token_enc untouched).
  getAccount: db.prepare(`SELECT account,label,kind FROM accounts WHERE account=?`),
  updateAccount: db.prepare(`UPDATE accounts SET account=?, label=? WHERE account=?`),
  updUsage: db.prepare(`UPDATE accounts SET five_hour_pct=COALESCE(?,five_hour_pct), seven_day_pct=COALESCE(?,seven_day_pct), usage_updated=datetime('now') WHERE account=?`),
  // window reset epochs — only the poller has these (the fleet's usage hook doesn't), so
  // it's a separate write; COALESCE keeps the last-known reset when a header is missing.
  updResets: db.prepare(`UPDATE accounts SET five_hour_reset=COALESCE(?,five_hour_reset), seven_day_reset=COALESCE(?,seven_day_reset) WHERE account=?`),
  // park an over-limit account for a TTL WITHOUT clobbering its real usage — pickRanked
  // skips it until parked_until passes (auto-recover); the poller keeps its % honest.
  parkAccount: db.prepare(`UPDATE accounts SET parked_until=datetime('now', ?) WHERE account=?`),
  getParked: db.prepare(`SELECT parked_until FROM accounts WHERE account=?`),
  // use-it-or-lose-it: of the accounts under the cutoff, the highest PRIORITY goes first.
  // A low-priority account is only used when every higher-priority account is spent
  // (over cap/cutoff, parked, disabled, reauth-needed, ...). Among same-priority rows, the
  // one whose WEEKLY window resets soonest goes first, so quota that is about to expire gets
  // spent before quota that keeps. No weekly window running — no reset, or a PAST one
  // (updResets COALESCE keeps the last-known reset, so an idle account's stays in the past) —
  // has nothing expiring and sorts after; ties fall back to lowest worst-window usage. Skip
  // disabled / over cutoff / tokenless / needs-reauth / currently-parked. Unpolled
  // (usage_updated IS NULL) sorts LAST so a freshly-added account isn't handed out as a
  // phantom "0%" before its first real poll.
  // Ranked (no LIMIT) so /api/select can skip client-excluded accounts on retry.
  // Takes the account KIND first (?1) — claude and codex pools never mix. A codex row whose
  // access token has already expired is skipped (the poller's 401→refresh path revives it);
  // handing out a dead token would just make the client's codex fail. A refresh_unknown codex row
  // is skipped too: its stored refresh token may already be spent, so it must never reach a box.
  pickRanked: db.prepare(`SELECT account,five_hour_pct,seven_day_pct,five_hour_reset,seven_day_reset,model_scope_pct,model_scope_reset,plan,token_exp,priority FROM accounts
    WHERE kind=?1 AND disabled=0 AND reauth_needed=0 AND token_enc IS NOT NULL
      AND max(five_hour_pct,seven_day_pct, CASE WHEN model_scope_reset IS NULL OR model_scope_reset > CAST(strftime('%s','now') AS INTEGER) THEN COALESCE(model_scope_pct,0) ELSE 0 END) < COALESCE(cap_pct, ?2)
      AND (parked_until IS NULL OR parked_until <= datetime('now'))
      AND (?1 <> 'codex' OR token_exp IS NULL OR token_exp > CAST(strftime('%s','now') AS INTEGER))
      AND (?1 <> 'codex' OR refresh_unknown=0)
    ORDER BY priority DESC, (usage_updated IS NULL) ASC,
      (seven_day_reset IS NULL OR seven_day_reset <= CAST(strftime('%s','now') AS INTEGER)) ASC, seven_day_reset ASC,
      max(five_hour_pct,seven_day_pct, CASE WHEN model_scope_reset IS NULL OR model_scope_reset > CAST(strftime('%s','now') AS INTEGER) THEN COALESCE(model_scope_pct,0) ELSE 0 END) ASC, usage_updated ASC`),
  insReq: db.prepare(`INSERT INTO request_log(account,host,ip,cwd,model,prompt,tokens) VALUES(?,?,?,?,?,?,?)`),
  insAccess: db.prepare(`INSERT INTO access_log(account,host,ip,action,result) VALUES(?,?,?,?,?)`),
  recentReq: db.prepare(`SELECT id,ts,account,host,ip,cwd,model,substr(prompt,1,400) AS prompt,tokens
    FROM request_log ORDER BY id DESC LIMIT ?`),
  recentAccess: db.prepare(`SELECT id,ts,account,host,ip,action,result FROM access_log ORDER BY id DESC LIMIT ?`),
  // julianday (not strftime string-parse) to dodge the sqlite-UTC trap; NULL when nothing polled yet
  pollAge: db.prepare(`SELECT CAST((julianday('now')-julianday(MAX(usage_updated)))*86400 AS INT) AS s FROM accounts WHERE usage_updated IS NOT NULL AND kind='claude'`),
  codexPollAge: db.prepare(`SELECT CAST((julianday('now')-julianday(MAX(usage_updated)))*86400 AS INT) AS s FROM accounts WHERE usage_updated IS NOT NULL AND kind='codex'`),
  statByHost: db.prepare(`SELECT host, count(*) AS requests, sum(coalesce(tokens,0)) AS tokens,
    max(ts) AS last FROM request_log GROUP BY host ORDER BY requests DESC`),
  // windowed per-second throughput: normalize host to substr before first '.' (falls back to
  // the raw host when there's no dot) so 'web1.local' and 'web1.other' merge into one 'web1'
  // row — GROUP BY repeats the CASE expression rather than the alias for sqlite portability.
  // normalize the host ONCE in a subquery (repeating the CASE in SELECT + GROUP BY tripped an
  // intermittent SQLite logic error) — group by the alias instead.
  statByHost1h: db.prepare(`SELECT host, count(*) AS requests, sum(coalesce(tokens,0)) AS tokens FROM (
      SELECT CASE WHEN instr(host,'.')>0 THEN substr(host,1,instr(host,'.')-1) ELSE host END AS host, tokens
      FROM request_log WHERE ts >= datetime('now','-1 hour')
    ) GROUP BY host ORDER BY requests DESC`),
  addKey: db.prepare(`INSERT INTO provider_keys(provider,label,key_enc,key_hint,status,last_checked)
    VALUES(?,?,?,?,?,datetime('now'))
    ON CONFLICT(provider,key_hint) DO UPDATE SET key_enc=excluded.key_enc, label=excluded.label,
      status=excluded.status, last_checked=datetime('now')`),
  // last_used is per-PROVIDER not per-key (correlated on provider_keys.provider) — fine for "which subs do I never touch"
  listKeys: db.prepare(`SELECT id,provider,label,key_hint,status,last_checked,created_at,
    (SELECT max(ts) FROM access_log a WHERE a.action='key' AND a.account=provider_keys.provider) AS last_used,
    -- stale = never fetched, or not fetched in 90d — surfaces "subs I'm paying for but never touch"
    (COALESCE((SELECT max(ts) FROM access_log a WHERE a.action='key' AND a.account=provider_keys.provider),'1970-01-01') < datetime('now','-90 days')) AS stale
    FROM provider_keys ORDER BY provider,id`),
  // read-only capability map: one row per provider with a working key (counts + newest last_checked, NEVER secrets).
  // label is correlated to the NEWEST key (the one getKeyByProvider actually serves) — max(label) picked an
  // arbitrary lexical max that could disagree with the served key when a provider has >1 working key.
  capabilities: db.prepare(`SELECT provider, count(*) AS keys,
      (SELECT label FROM provider_keys p2 WHERE p2.provider=provider_keys.provider AND p2.status='working' ORDER BY id DESC LIMIT 1) AS label,
      max(last_checked) AS last_checked
    FROM provider_keys WHERE status='working' GROUP BY provider ORDER BY provider`),
  // ranked working keys for a provider (newest first) so /api/keys/:provider can
  // skip a client-excluded key on retry — mirrors accounts' pickRanked/exclude.
  rankedKeys: db.prepare(`SELECT id,key_enc,label,key_hint FROM provider_keys WHERE provider=? AND status='working' ORDER BY id DESC`),
  delKey: db.prepare(`DELETE FROM provider_keys WHERE id=? RETURNING provider,key_hint`),
  // provider-key liveness poller (mirror of the account poller): keys are otherwise
  // insert-and-forget, so a revoked key stays 'working' forever and gets served silently.
  allWorkingKeys: db.prepare(`SELECT id,provider,key_enc FROM provider_keys WHERE status='working'`),
  getKeyRow: db.prepare(`SELECT id,provider,key_enc,label FROM provider_keys WHERE id=?`),
  setKeyStatus: db.prepare(`UPDATE provider_keys SET status=?, last_checked=datetime('now') WHERE id=?`),
  keyStatusCounts: db.prepare(`SELECT status, count(*) AS c FROM provider_keys GROUP BY status`),
  // --- kanban board (cards ARE the queue; workers claim over HTTP) ---
  listCards: db.prepare(`SELECT id,title,cwd,model,effort,host,prompt,status,turns,session_id,worker,error,position,created_at,updated_at,claimed_at
    FROM board_cards ORDER BY position, id`),
  getCard: db.prepare(`SELECT * FROM board_cards WHERE id=?`),
  insertCard: db.prepare(`INSERT INTO board_cards(title,cwd,model,effort,host,prompt,status,position)
    VALUES(?,?,?,?,?,?,'todo',?) RETURNING *`),
  // atomic claim: node:sqlite is synchronous so this single UPDATE serializes concurrent
  // worker claims — two workers can never grab the same card. RETURNING gives the row (or none).
  // host filter: a worker only claims cards addressed to its box (host=?) or to any box (host='').
  claimNext: db.prepare(`UPDATE board_cards SET status='running', worker=?, claimed_at=datetime('now'), updated_at=datetime('now')
    WHERE id=(SELECT id FROM board_cards WHERE status='todo' AND (host='' OR host=?) ORDER BY position, id LIMIT 1) RETURNING *`),
  // finish: append this run to the turns thread, store session id, flip to done/error
  finishCard: db.prepare(`UPDATE board_cards SET status=?, turns=?, session_id=COALESCE(?,session_id), error=?, updated_at=datetime('now')
    WHERE id=? RETURNING *`),
  // followup: user adds another prompt on a settled card → re-queue; session_id is kept so
  // the worker's --resume continues the SAME Claude conversation with full context.
  followupCard: db.prepare(`UPDATE board_cards SET prompt=?, status='todo', error=NULL, worker=NULL, claimed_at=NULL, updated_at=datetime('now')
    WHERE id=? RETURNING *`),
  patchCard: db.prepare(`UPDATE board_cards SET title=?, position=?, updated_at=datetime('now') WHERE id=? RETURNING *`),
  retryCard: db.prepare(`UPDATE board_cards SET status='todo', error=NULL, worker=NULL, claimed_at=NULL, updated_at=datetime('now') WHERE id=? RETURNING *`),
  delCard: db.prepare(`DELETE FROM board_cards WHERE id=? RETURNING id`),
  maxCardPos: db.prepare(`SELECT COALESCE(MAX(position),0) AS m FROM board_cards`),
  // drag-to-reorder priority: only todo cards reorder (workers own running); lower pos claimed first
  setCardPos: db.prepare(`UPDATE board_cards SET position=?, updated_at=datetime('now') WHERE id=? AND status='todo'`),
};

// live worker roster: workerId (host/pid) → {host, lastSeen, cardId, activity, actTs}.
// Fed by /api/board/claim (idle polls) + /api/board/activity (streamed tool/thinking heartbeats
// during a run). Powers the create-modal host picker AND the bottom worker-activity panel.
const workers = new Map();
const liveHosts = () => {
  const cut = Date.now() - 120000;
  return [...new Set([...workers.values()].filter((w) => w.lastSeen > cut && w.host).map((w) => w.host))].sort();
};
function sweepWorkers() {
  const now = Date.now();
  for (const [id, w] of workers) if (now - w.lastSeen > 300000) workers.delete(id);
}

// ---- websocket hub ------------------------------------------------------
// browsers abort unless the server echoes one offered subprotocol — echo 'aigate', never the bearer
const wss = new WebSocketServer({ noServer: true, handleProtocols: (protocols) => (protocols.has('aigate') ? 'aigate' : false) });
function broadcast(type, data) {
  if (wss.clients.size === 0) return;   // 0 dashboard tabs is the common case — skip stringify + loop
  const msg = JSON.stringify({ type, data, ts: new Date().toISOString() });
  for (const ws of wss.clients) {
    // backpressure guard: a half-open socket never drains — it would buffer every broadcast forever
    if (ws.bufferedAmount > 4e6) { ws.terminate(); continue; }
    if (ws.readyState === 1) try { ws.send(msg); } catch {}
  }
}
// every audited event also hits the live feed — an audit row nobody sees is not accountability
function logAccess(account, host, ip, action, result) {
  host = shortHost(host);
  q.insAccess.run(account, host, ip, action, result);
  broadcast('access', { account, host, ip, action, result });
}
// one-pass count of unusable accounts — shared by /health and the reasoned select-503.
// over_cutoff counts the accounts that clear EVERY other gate and are excluded purely
// for being out of quota. Without it, a routine "two accounts are over their 7-day
// window" reads on /health as selectable<accounts with parked/reauth/disabled all 0 —
// an unexplained gap that gets escalated as a suspected outage every time it happens.
// cap_pct: integer 1..100 or null (clear). undefined = not sent.
const parseCap = (v) => v === undefined || v === null ? { value: null }
  : Number.isInteger(v) && v >= 1 && v <= 100 ? { value: v } : { error: 'cap_pct must be an integer 1..100, or null to clear' };
// priority: integer -100..100, or null (reset to default 0). undefined = not sent.
const parsePriority = (v) => v === undefined || v === null ? { value: null }
  : Number.isInteger(v) && v >= -100 && v <= 100 ? { value: v } : { error: 'priority must be an integer -100..100, or null to reset' };
// Worst active Claude window, including per-model weekly buckets that are still in
// their reset period. Mirrors pickRanked's three-way max exactly.
const claudeWorstUsage = (a, nowS = Math.floor(Date.now() / 1000)) => {
  const modelScopeActive = a.model_scope_reset == null || a.model_scope_reset > nowS;
  const modelScopePct = modelScopeActive ? (a.model_scope_pct || 0) : 0;
  return Math.max(a.five_hour_pct || 0, a.seven_day_pct || 0, modelScopePct);
};
const tally = (list, cutoff = CUTOFF, kind = 'claude') => {
  let parked = 0, reauth = 0, disabled = 0, over_cutoff = 0, refresh_unknown = 0;
  for (const a of list) {
    if (a.kind !== kind) continue;
    parked += a.parked; reauth += a.reauth_needed; disabled += a.disabled;
    if (kind === 'codex') refresh_unknown += a.refresh_unknown || 0;
    // mirrors pickRanked's WHERE exactly: the other gates first, then the usage test
    if (!a.disabled && !a.reauth_needed && a.has_token && !a.parked && !(kind === 'codex' && a.refresh_unknown)
        && claudeWorstUsage(a) >= (a.cap_pct ?? cutoff)) over_cutoff++;
  }
  return { parked, reauth, disabled, over_cutoff, ...(kind === 'codex' ? { refresh_unknown } : {}) };
};
// fire-and-forget outbound alert; never throws into a request path
function alert(text, extra = {}) {
  if (!ALERT_WEBHOOK) return;
  fetch(ALERT_WEBHOOK, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text, ts: new Date().toISOString(), ...extra }),
    signal: AbortSignal.timeout(10000), redirect: 'error',
  }).catch((e) => console.error('[alert] webhook failed', String((e && e.message) || e)));
}
// selection-outage edge trigger: alert only on the 0↔>0 transition, not every probe
let zeroAlerted = false;
function noteSelectable(n, ctx) {
  if (n === 0 && !zeroAlerted) { zeroAlerted = true; alert('aigate: 0 selectable accounts — selection is down' + (ctx && ctx.via === 'prompt' ? ' (seen by POST /api/prompt)' : ''), ctx); }
  else if (n > 0 && zeroAlerted) { zeroAlerted = false; alert('aigate: recovered — accounts selectable again'); }
}
// last poller cycle health, surfaced on /health so fleet autoheal/dashboard see degradation
let lastPoll = { ts: null, ok: 0, failed: [] };

// ---- auth-failure throttle (in-memory) ---------------------------------
// bounded by distinct attacker IPs seen within the window; a periodic sweep evicts
// expired entries so a spray of one-shot IPs can't grow the map unbounded.
const authFails = new Map();   // ip -> { fails, first, until }
const isLoopback = (ip) => ip === '::1' || ip === '127.0.0.1' || ip === '::ffff:127.0.0.1' || ip === '';
function authLocked(ip) { const e = authFails.get(ip); return !!(e && e.until > Date.now()); }
function authFail(ip) {
  if (isLoopback(ip)) return;
  const now = Date.now();
  let e = authFails.get(ip);
  if (!e || now - e.first > AUTH_WINDOW_MS) e = { fails: 0, first: now, until: 0 };
  e.fails++;
  if (e.fails >= AUTH_MAX_FAILS) e.until = now + AUTH_LOCK_MS;
  authFails.set(ip, e);
}
function authOk(ip) { if (authFails.has(ip)) authFails.delete(ip); }
function sweepAuthFails() {
  const now = Date.now();
  for (const [ip, e] of authFails) if (e.until < now && now - e.first > AUTH_WINDOW_MS) authFails.delete(ip);
}

// ---- http helpers -------------------------------------------------------
// header-only: a ?token= bearer would land in edge (NPM) access logs and outlive rotation
const authed = (req) => {
  const h = req.headers.authorization || '';
  if (h.startsWith('Bearer ') && tokenMatches(h.slice(7), TOKEN)) return true;   // machine clients
  // the real `claude` binary sends x-api-key (not Authorization) when launched with
  // ANTHROPIC_API_KEY rather than ANTHROPIC_AUTH_TOKEN — same shared secret, timing-safe,
  // so accepting it here doesn't add a second credential, just a second header shape.
  if (tokenMatches(String(req.headers['x-api-key'] || ''), TOKEN)) return true;
  // browser: a signed session cookie from a password login (only when configured)
  return !!DASH_PW && verifySession(SESS_SECRET, parseCookie(req.headers.cookie, SESS_COOKIE));
};
const reqIp = (req) => clientIp(req.headers, req.socket.remoteAddress, { trustProxy: trustProxy(), proxies: trustedProxies() });
// FQDN → short hostname: everything before the first '.' (empty/undefined-safe). One
// box may report 'mbp.shoemoney.ai' one call and 'mbp' the next — normalize so they
// collapse to the same row instead of splitting stats/routing across both spellings.
const shortHost = (h) => String(h || '').split('.')[0];
// collect Buffers and decode ONCE: coercing each chunk to a string splits a multibyte
// UTF-8 sequence (emoji/CJK) across TCP boundaries into replacement chars; the 1MB cap
// must count bytes, not UTF-16 units. Never rejects (bad/oversized body → {}); JSON that is
// neither an object nor an array (null, "str", 42) is {} too, so handlers can always dereference it.
const body = (req) => new Promise((resolve) => {
  const chunks = []; let n = 0, settled = false;
  const done = (v) => { if (!settled) { settled = true; resolve(v); } };
  // stop buffering past 1MB but DON'T destroy the socket — the handler still needs
  // a live connection to send its 413 back; pause so we ignore the rest of the body.
  req.on('data', (c) => { n += c.length; if (n > 1e6) { req.pause(); return done({ __oversized: true }); } chunks.push(c); }); // sentinel — 413 paths below send connection: close
  req.on('end', () => { try { const v = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; done(v && typeof v === 'object' ? v : {}); } catch { done({}); } });
  // a client abort / socket error must still settle the promise, else the awaiting
  // handler hangs forever holding the request open (slow-loris-style pre-handler leak).
  req.on('close', () => done({}));
  req.on('error', () => done({}));
});
const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(JSON.stringify(obj)); };

// Antigravity rows -> API shape. `remaining_pct` is what `agy usage` prints; `pct` is used (100 - remaining), like the other providers.
const agyRows = () => q.listAgy.all().map((r) => {
  let windows = [];
  try { windows = JSON.parse(r.windows); } catch { /* corrupt row shows as no windows */ }
  return { account: r.account, label: r.label, plan: r.plan, usage_age_s: r.usage_age_s, updated_at: r.updated_at,
    windows: windows.map((w) => ({ group: w.group, window: w.window, remaining_pct: w.remaining_pct, pct: Math.round((100 - w.remaining_pct) * 10) / 10, resets_at: w.resets_at || null })) };
});
function parseAgyBody(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return { error: 'JSON object required' };
  const account = String(b.account || '');
  if (!/^[A-Za-z0-9._@-]{1,64}$/.test(account)) return { error: 'account: 1-64 chars of letters, digits . _ @ -' };
  if (!Array.isArray(b.windows) || !b.windows.length || b.windows.length > 16) return { error: 'windows: 1-16 entries required' };
  const windows = [];
  for (const w of b.windows) {
    const group = String(w && w.group || '').slice(0, 80);
    const win = w && w.window;
    const rem = Number(w && w.remaining_pct);
    if (!group || (win !== 'weekly' && win !== 'five_hour') || !Number.isFinite(rem) || rem < 0 || rem > 100) return { error: 'each window needs group, window (weekly|five_hour) and remaining_pct 0-100' };
    let resets_at = null;
    if (w.resets_at != null && w.resets_at !== '') { const t = Date.parse(w.resets_at); if (!Number.isFinite(t)) return { error: 'resets_at must be an ISO time' }; resets_at = new Date(t).toISOString(); }
    windows.push({ group, window: win, remaining_pct: rem, resets_at });
  }
  return { account, label: b.label == null ? null : String(b.label).slice(0, 120), plan: b.plan == null ? null : String(b.plan).slice(0, 60), windows };
}
// Anthropic Messages-protocol error shape — a claude-binary or SDK client parses THIS,
// not aigate's plain {error}. Same headers as json() so nothing downstream (caches, XSS
// sniffing) treats a proxy error differently from any other aigate response.
const aerr = (res, code, type, message) => { res.writeHead(code, { 'content-type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(JSON.stringify({ type: 'error', error: { type, message } })); };
// OpenAI-protocol error shape — codex/opencode parse {error:{message,type,code}}.
const oerr = (res, code, message, type = 'invalid_request_error') => { res.writeHead(code, { 'content-type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(JSON.stringify({ error: { message, type, code: String(code) } })); };
// prefix-shaped secrets only (sk-…, ghp…, xoxb…) — no generic long-hex rule, git SHAs must survive
const scrub = (s) => String(s || '').replace(/\b((?:sk-ant-|sk-or-|sk_car_|nvapi-|esecret_|gsk_|xai-|csk-|fw_|jina_|r8_|hf_|ghp_|gho_|luma-|key_|pa-|AKIA|sk_|AIza|sk-|ghp|gho|xox[bp]|tvly|pplx|fc)[A-Za-z0-9_-]{12,})\b/g, (m) => m.slice(0, 8) + '…[redacted]');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff' };

// Sanitize + vault ONE provider key. Shared by POST /api/keys and the bulk import so
// the paste-mistake guards (quote-strip, export/NAME= reject) live in exactly one place.
// Returns { error } (400-worthy) OR { ok, provider, hint, warning }. warning is non-fatal
// (unknown provider, or key not matching the catalog prefix) — the caller still 200s.
function vaultOneKey(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'entry must be an object {provider,key,label}' };
  if (raw.label != null && typeof raw.label !== 'string') return { error: 'label must be a string' };
  const provider = String(raw.provider || '').trim().toLowerCase();
  if (!provider) return { error: 'provider required' };
  if (/[/\s]/.test(provider)) return { error: 'provider cannot contain spaces or slashes' };
  if (!/^[a-z0-9._-]+$/.test(provider)) return { error: 'provider must match [a-z0-9._-]+' };
  let key = String(raw.key || '').trim();
  const qm = /^(['"])([\s\S]*)\1$/.exec(key); if (qm) key = qm[2];   // strip one layer of matching quotes
  if (!key || /\s/.test(key) || /^(export\s|\w+=)/.test(key))
    return { error: 'key looks malformed (whitespace or an export/NAME= prefix — send the raw value only)' };
  // THE compliance invariant, store-time half: a setup-token belongs on an account
  // (the selector path), never in the provider-key vault the proxy reads from —
  // otherwise it would eventually get handed to /v1/messages and relayed, which is
  // exactly the spoofing pattern COMPLIANCE.md says aigate must never be.
  if (provider === 'anthropic' && key.startsWith('sk-ant-oat'))
    return { error: "that's a Claude Code OAuth token (setup-token), not an API key — vault it as an ACCOUNT via POST /api/accounts; the proxy only serves real API keys" };
  const hint = key.slice(0, 8) + '…' + key.slice(-4) + '#' + createHash('sha256').update(key).digest('hex').slice(0, 8);
  const status = (raw.status === 'working' || raw.status === 'disabled') ? raw.status : 'working';
  q.addKey.run(provider, raw.label || '', encrypt(key), hint, status);
  const meta = PROVIDER_BY_ID.get(provider);
  let warning;
  if (!isKnownProvider(provider)) warning = `unknown provider ${provider} — not in the catalog`;
  else if (meta.prefix && !key.startsWith(meta.prefix))
    warning = `key doesn't start with the expected ${provider} prefix "${meta.prefix}" — did you paste the right key into the right slot?`;
  return { ok: true, provider, hint, warning };
}

// ---- /v1/messages proxy (API-key providers only) -------------------------
// Claude subscription OAuth NEVER flows through this path — it reads only from
// provider_keys (q.rankedKeys), never accounts. See COMPLIANCE.md.
// base() is a lazy getter so a test can override
// the upstream via env without a process restart, and removing the override must make
// a test fail — the getter reads process.env on every call, never caches it.
const PROXY_UPSTREAMS = {
  openrouter: { base: () => (process.env.AIGATE_PROXY_UPSTREAM_OPENROUTER || 'https://openrouter.ai/api').replace(/\/+$/, ''), auth: 'bearer' },
  kimi:       { base: () => (process.env.AIGATE_PROXY_UPSTREAM_KIMI || 'https://api.kimi.com/coding').replace(/\/+$/, ''), auth: 'bearer' },
  muse:       { base: () => (process.env.AIGATE_PROXY_UPSTREAM_MUSE || 'https://api.meta.ai').replace(/\/+$/, ''), auth: 'bearer' },
  // dashscope's "claude-code-proxy" Anthropic gate (keys vault under qwencloud). Its
  // pydantic validator 500s on role:"system" INSIDE messages[] — claude 2.1.x injects
  // exactly those (verified 2026-08-27 + 2026-08-29) — so systemToUser rewrites them.
  qwen:       { base: () => (process.env.AIGATE_PROXY_UPSTREAM_QWEN || 'https://dashscope-intl.aliyuncs.com/api/v2/apps/claude-code-proxy').replace(/\/+$/, ''), auth: 'bearer', vault: 'qwencloud', systemToUser: true },
  anthropic:  { base: () => (process.env.AIGATE_PROXY_UPSTREAM_ANTHROPIC || 'https://api.anthropic.com').replace(/\/+$/, ''), auth: 'x-api-key' },
};
// Route an incoming model name to {provider, model}. Rules are tried in order; the
// last one always matches, so this only returns null for a non-string/empty model.
// claude-* tiers exist because the real claude binary fires background haiku calls
// (title gen, compaction) on a tier the caller never picked explicitly — leaving those
// unmapped presents as random flakiness rather than a config error.
function resolveRoute(model) {
  if (typeof model !== 'string' || !model.trim()) return null;
  const colon = model.indexOf(':');
  if (colon > 0 && PROXY_UPSTREAMS[model.slice(0, colon)])
    return { provider: model.slice(0, colon), model: model.slice(colon + 1) };
  if (/^claude-/i.test(model)) {
    // ?: binds looser than || — without the parens, `a ? b : c || ''` reads as
    // `a ? b : (c || '')`, so an unset AIGATE_PROXY_SMALL on a haiku-shaped model
    // would throw on undefined.trim() instead of falling through to anthropic.
    const alias = ((/haiku/i.test(model) ? process.env.AIGATE_PROXY_SMALL : process.env.AIGATE_PROXY_MAIN) || '').trim();
    const ac = alias.indexOf(':');
    if (ac > 0 && PROXY_UPSTREAMS[alias.slice(0, ac)])
      return { provider: alias.slice(0, ac), model: alias.slice(ac + 1) };
    // alias env unset (or malformed) → passthrough to anthropic unchanged; a real vaulted
    // API key serves it, or the no-working-key 529 downstream says what's missing
    return { provider: 'anthropic', model };
  }
  if (model.includes('/')) return { provider: 'openrouter', model };
  if (model.startsWith('kimi')) return { provider: 'kimi', model };
  if (model.startsWith('muse')) return { provider: 'muse', model };
  // bare qwen3-* names only — 'qwen/...' already went to openrouter via the slash rule
  if (/^qwen/i.test(model)) return { provider: 'qwen', model };
  return { provider: 'openrouter', model };
}
// ---- /v1/chat/completions proxy (OpenAI scheme — codex, opencode, any OAI client) -
// Same posture as /v1/messages: vaulted API keys only, same failover/audit/streaming,
// different wire shape. Bases differ from the Anthropic map (openrouter's OAI root is
// /api/v1, not /api), so this is its own table — every entry mirrors a catalog oaiCompat
// provider and all of them authenticate Authorization: Bearer. Vault names match 1:1.
const OAI_UPSTREAMS = {
  openai:     { base: () => (process.env.AIGATE_OAI_UPSTREAM_OPENAI || 'https://api.openai.com/v1').replace(/\/+$/, '') },
  openrouter: { base: () => (process.env.AIGATE_OAI_UPSTREAM_OPENROUTER || 'https://openrouter.ai/api/v1').replace(/\/+$/, '') },
  qwencloud:  { base: () => (process.env.AIGATE_OAI_UPSTREAM_QWENCLOUD || 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1').replace(/\/+$/, '') },
  groq:       { base: () => (process.env.AIGATE_OAI_UPSTREAM_GROQ || 'https://api.groq.com/openai/v1').replace(/\/+$/, '') },
  deepseek:   { base: () => (process.env.AIGATE_OAI_UPSTREAM_DEEPSEEK || 'https://api.deepseek.com').replace(/\/+$/, '') },
  xai:        { base: () => (process.env.AIGATE_OAI_UPSTREAM_XAI || 'https://api.x.ai/v1').replace(/\/+$/, '') },
  together:   { base: () => (process.env.AIGATE_OAI_UPSTREAM_TOGETHER || 'https://api.together.xyz/v1').replace(/\/+$/, '') },
  fireworks:  { base: () => (process.env.AIGATE_OAI_UPSTREAM_FIREWORKS || 'https://api.fireworks.ai/inference/v1').replace(/\/+$/, '') },
  venice:     { base: () => (process.env.AIGATE_OAI_UPSTREAM_VENICE || 'https://api.venice.ai/api/v1').replace(/\/+$/, '') },
  perplexity: { base: () => (process.env.AIGATE_OAI_UPSTREAM_PERPLEXITY || 'https://api.perplexity.ai').replace(/\/+$/, '') },
  // LAN model server (oMLX on wick), reached as tina:<model-id>. It takes any bearer.
  tina:       { base: () => (process.env.AIGATE_OAI_UPSTREAM_TINA || 'http://192.168.1.5:8765/v1').replace(/\/+$/, '') },
};
// Model → {provider, model}. Colon prefix wins; a slash means the caller picked an
// openrouter-style id outright, so it beats every bare-name rule (openai/gpt-5 stays
// an openrouter call). The last rule always matches — null only for non-strings.
function resolveOaiRoute(model) {
  if (typeof model !== 'string' || !model.trim()) return null;
  const colon = model.indexOf(':');
  if (colon > 0 && OAI_UPSTREAMS[model.slice(0, colon)])
    return { provider: model.slice(0, colon), model: model.slice(colon + 1) };
  if (model.includes('/')) return { provider: 'openrouter', model };
  if (/^(gpt|chatgpt|o[1-9]|codex)/i.test(model)) return { provider: 'openai', model };
  if (/^qwen/i.test(model)) return { provider: 'qwencloud', model };
  if (/^deepseek/i.test(model)) return { provider: 'deepseek', model };
  if (/^(grok|xai)/i.test(model)) return { provider: 'xai', model };
  if (/^(sonar|pplx)/i.test(model)) return { provider: 'perplexity', model };
  return { provider: 'openrouter', model };
}
const PROXY_BODY_MAX = 32 * 1024 * 1024;
// Real Messages payloads (big contexts, base64 images) blow past body()'s 1MB cap, and
// body() swallows a parse error into {} — silently forwarding garbage to a paid upstream
// is worse than a 1MB-scoped tool ever risked. This one settles the SAME way on
// close/error (slow-loris note above body()) but reports oversize/bad-json instead of
// guessing.
function rawJsonBody(req, maxBytes = PROXY_BODY_MAX) {
  return new Promise((resolve) => {
    const chunks = []; let n = 0, settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    req.on('data', (c) => { n += c.length; if (n > maxBytes) { req.pause(); return done({ oversized: true }); } chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return done({ badjson: true });
      try { done({ body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); }
      catch { done({ badjson: true }); }
    });
    req.on('close', () => done({ aborted: true }));
    req.on('error', () => done({ aborted: true }));
  });
}

// ---- account selection (shared by GET /api/select and POST /api/prompt) ----------
// Walk the ranked candidates, not just the top one: a poison account (corrupt
// ciphertext or a since-rotated key) used to throw on decrypt and 500 — and
// pickRanked kept re-electing it, so EVERY select 500'd forever. Park a poison
// account (so pickRanked skips it), audit the fault, and fall through to next.
async function pickAccount(kind, { excl = new Set(), dry = false, host = '', ip = '', act = 'select' } = {}) {
  let picked = null, tok = null, auth = null;
  for (const r of q.pickRanked.all(kind, CUTOFF)) {
    if (excl.has(r.account)) continue;
    if (dry) { picked = r; break; }   // no credential leaves, so nothing to decrypt or refresh
    const row = q.getToken.get(r.account);
    if (!row || !row.token_enc) continue;   // TOCTOU: deleted between rank and read
    if (kind === 'codex') {
      const f = await codexFresh(r.account);
      if (f.decryptFail) { q.parkAccount.run('+60 minutes', r.account); logAccess(r.account, host, ip, act, 'decrypt-fail — parked 60m'); continue; }
      if (f.error) { logAccess(r.account, host, ip, act, 'codex-refresh-fail'); continue; }
      auth = f.auth; picked = r; break;
    }
    try { tok = decrypt(row.token_enc); picked = r; break; }
    catch {
      q.parkAccount.run('+60 minutes', r.account);
      logAccess(r.account, host, ip, act, 'decrypt-fail — parked 60m');
    }
  }
  return { picked, tok, auth };
}
// reasoned 503 body: WHY is nothing servable — one account may tick several counters.
// Tally BEFORE the audit so the feed AND /api/access record the reason, not a bare 'none-available'.
function noneAvailable(kind, { dry, host, ip, act, via = 'select' }) {
  const all = q.listAccounts.all().filter((a) => a.kind === kind);
  const { parked, reauth, disabled, over_cutoff, refresh_unknown } = tally(all, CUTOFF, kind);
  logAccess(null, host, ip, act, `none-available${kind === 'codex' ? ' (codex)' : ''} · ${all.length} accts (${parked} parked, ${reauth} re-auth, ${disabled} off, ${over_cutoff} over cutoff${kind === 'codex' ? `, ${refresh_unknown} refresh_unknown` : ''})`);
  if (kind === 'claude' && !dry) noteSelectable(0, { via, accounts: all.length, parked, reauth, disabled, over_cutoff });   // edge-alert on first outage
  return { error: kind === 'codex' ? 'no codex account with headroom' : 'no account with headroom', accounts: all.length, parked, reauth, disabled, over_cutoff, ...(kind === 'codex' ? { refresh_unknown } : {}) };
}

// Store a Codex auth.json that a client (or a prompt-API run) ended up with back in the vault.
// Applied only if its refresh_token differs AND last_refresh is newer than the stored copy.
// Returns { error, code } or { applied, reason, account }.
function applyCodexSync(raw, ip) {
  const n = normalizeCodexAuth(raw);
  if (n.error) return { code: 400, error: n.error };
  if (!Number.isFinite(Date.parse(raw.last_refresh))) return { code: 400, error: 'auth_json needs last_refresh' };
  const row = q.codexByExt.get(n.account_id);
  if (!row) return { code: 404, error: 'no codex account for that account_id' };
  const reply = (applied, reason) => { logAccess(row.account, '', ip, 'codex-sync', applied ? 'applied' : reason); return { applied, reason, account: row.account }; };
  let cur; try { cur = JSON.parse(decrypt(row.token_enc)); } catch { cur = null; }   // unreadable stored copy: anything valid replaces it
  if (cur && cur.tokens) {
    if (cur.tokens.refresh_token === n.auth.tokens.refresh_token) return reply(false, 'same refresh_token');
    if (!(Date.parse(n.auth.last_refresh) > Date.parse(cur.last_refresh))) return reply(false, 'not newer than stored last_refresh');
  }
  // a refresh in flight will persist its own rotation — applying under it would be clobbered or clobber it
  if (codexInflight.has(row.account)) return reply(false, 'refresh in flight');
  durably(() => q.syncCodexAuth.run(encrypt(JSON.stringify(n.auth)), n.exp, n.plan, row.account));
  ledgerNote(n.auth);
  broadcast('accounts', q.listAccounts.all());
  return reply(true, 'applied');
}
// Park an over-limit account for `mins` so the next select skips it; returns parked_until, or null for an unknown account.
function parkForLimit(account, mins, host, ip) {
  if (q.parkAccount.run(`+${mins} minutes`, account).changes === 0) return null;
  logAccess(account, host, ip, 'limit', `parked ${mins}m`);
  broadcast('accounts', q.listAccounts.all());
  return q.getParked.get(account).parked_until;
}
// A claude run's limit text cannot say whether it was one model's weekly cap or the whole account, so cool only
// the requested model in the relay pool (other models keep serving); a wrong guess self-heals as the next run
// on another model reports its own limit. An account the pool cannot block falls back to the old whole-account park.
function coolClaudeModel(account, model, mins, ip) {
  if (!claudePool.markExhausted(account, { window: 'model', model, resetAt: Date.now() + mins * 60000, reason: 'prompt_limit' })) return parkForLimit(account, mins, '', ip);
  logAccess(account, '', ip, 'limit', `${model} cooled ${mins}m`);
}
// Audit row + live-feed event for a prompt: scrubbed and cut to 400 chars, never retain full prompts.
function recordPrompt({ account, host, ip, cwd, model, prompt, tokens }) {
  const text = scrub(prompt).slice(0, 400);
  q.insReq.run(account || '', shortHost(host), ip, cwd || '', model || '', text, tokens ?? null);
  broadcast('prompt', { account, host: shortHost(host), ip, cwd, model, prompt: text, ts: new Date().toISOString() });
}

// ---- POST /api/prompt (feature-flagged: AIGATE_PROMPT_API=1) --------------------------------------
// One text-in/text-out prompt through the OFFICIAL claude/codex binary on a vaulted account. aigate
// spawns the binary (src/prompt-runner.js); it never calls Anthropic/ChatGPT with the credential itself.
const promptApiOn = () => process.env.AIGATE_PROMPT_API === '1';
let promptModelMap = null;
const promptModels = () => (promptModelMap ||= createModelMap(DB_PATH));
// administrator bearer only: no dashboard cookie (a browser must not be able to spend subscriptions
// cross-site) and no x-api-key (that is the header the /v1 proxy path accepts)
const adminBearer = (req) => { const h = req.headers.authorization || ''; return h.startsWith('Bearer ') && tokenMatches(h.slice(7), TOKEN); };
const PROMPT_KEYS = new Set(['role', 'prompt', 'system', 'timeout_s']);
const PROMPT_MAX_BYTES = 400000;   // 100000 characters at 4 bytes each; the prompt travels on stdin, so no argv limit applies
const KILL_GRACE_S = 10;           // slack on top of the run's timeout when checking a codex token will outlive it
let promptActive = 0;
const promptRuns = new Set();      // in-flight runs: { abort(), done } — shutdown() aborts them and waits
const codexBusy = new Set();       // codex accounts with a run in flight: one run per refresh-token family
function promptReply(res, code, obj, headers = {}) {
  res.writeHead(code, { 'content-type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers });
  res.end(JSON.stringify(obj));
}
// spend-attribution lease on the run's throwaway CODEX_HOME (same record aigate-codex.sh posts); '' closes it
function promptLease(scope, account) {
  const v = validateSessions({ source: 'codex', host: shortHost(hostname()) || 'aigate', session_id: null, scope, account, kind: 'codex', via: 'prompt-api', ts: new Date().toISOString() }, Date.now());
  if (v.ok) upsertSessions(db, v.sessions);
}
// A login the codex binary rotated during a run exists nowhere else, so it must reach the vault. Offer it to
// the /api/codex/sync path (waiting out a refresh in flight once); anything but applied / same refresh_token
// means the vault cannot trust its own copy any more: mark the account refresh-unknown (which alerts).
async function storeRotated(a, ip, accountHint, { dropStale = false } = {}) {
  let r;
  try {
    r = applyCodexSync(a, ip);
    if (!r.error && r.reason === 'refresh in flight') {
      const inflight = codexInflight.get(r.account);
      if (inflight) await inflight.catch(() => {});
      r = applyCodexSync(a, ip);
    }
  } catch (e) { r = { error: 'sync threw: ' + String((e && e.message) || e) }; }
  if (r.applied || r.reason === 'same refresh_token') return { ok: true };
  // boot only: a leftover the vault already supersedes is no lost rotation, so it must not halt a healthy account
  if (dropStale && r.reason === 'not newer than stored last_refresh') { console.log(`[prompt] boot sweep: leftover login for ${r.account} is not newer than the vault copy — discarded`); return { ok: true }; }
  const why = r.error || r.reason;
  promptRotationFailed(r.account || accountHint, `a prompt run rotated the login but it could not be stored (${why})`);
  return { ok: false, reason: why };
}
function promptRotationFailed(account, why) {
  if (account) markRefreshUnknown(account, why);
  else console.error('[prompt] rotated login could not be stored and its account is unknown —', why);
}
// leftovers from a crash or an unstorable rotation: offered to the vault, then deleted (boot only)
const promptStats = () => ({ active: promptActive, busy: [...codexBusy] });
const promptBootSweep = () => sweepLeftovers({ offer: (a, hint) => storeRotated(a, 'boot', hint, { dropStale: true }), rotationFailed: promptRotationFailed });
// log which requested-off codex features are still effectively on (the parser fail-closed + read-only sandbox are the control)
async function promptSelfCheck() {
  try {
    const s = await codexSurface();
    console.log(`[prompt] codex features disabled: ${s.disable.length}; still effectively ON: ${s.still_on.length ? s.still_on.join(', ') : 'none'}`);
    if (s.still_on.length) console.warn('[prompt] WARNING: --disable did not turn these codex features off:', s.still_on.join(', '), '— runs that use any tool are refused by the output parser');
  } catch (e) { console.error('[prompt] codex feature self-check failed:', String((e && e.message) || e)); }
}
async function handlePrompt(req, res, p) {
  const ip = reqIp(req);
  if (!adminBearer(req)) return promptReply(res, 401, { ok: false, error: 'administrator bearer token required' });
  if (p === '/api/models') {
    const m = promptModels()();
    let codex_surface;
    try { codex_surface = await codexSurface(); } catch (e) { codex_surface = { error: String((e && e.message) || e) }; }
    return promptReply(res, 200, { ok: true, source: m.source, path: m.path, ...(m.override_invalid ? { override_invalid: true } : {}), roles: m.roles, codex_surface });
  }
  if (shuttingDown) return promptReply(res, 503, { ok: false, error: 'shutting down' }, { 'retry-after': '10' });   // shutdown() only waits for runs it already knows about
  const b = await body(req);
  if (b.__oversized) { res.writeHead(413, { 'content-type': 'application/json', 'Cache-Control': 'no-store', connection: 'close' }); return res.end(JSON.stringify({ ok: false, error: 'body too large' })); }
  const bad = (error, extra = {}) => promptReply(res, 400, { ok: false, error, ...extra });
  for (const k of Object.keys(b)) if (!PROMPT_KEYS.has(k)) return bad(`unknown field "${k}" — callers pick a role, never a model`);
  const models = promptModels()();
  if (typeof b.role !== 'string' || !Object.hasOwn(models.roles, b.role)) return bad('unknown or missing role', { valid_roles: Object.keys(models.roles) });
  if (typeof b.prompt !== 'string' || b.prompt.length < 1 || b.prompt.length > 100000) return bad('prompt must be a string of 1..100000 characters');
  if (b.system != null && (typeof b.system !== 'string' || b.system.length > 20000)) return bad('system must be a string of at most 20000 characters');
  if (Buffer.byteLength(b.prompt) > PROMPT_MAX_BYTES || (b.system && Buffer.byteLength(b.system) > PROMPT_MAX_BYTES)) return bad(`prompt/system exceed ${PROMPT_MAX_BYTES} bytes`);
  if (b.timeout_s != null && !(typeof b.timeout_s === 'number' && Number.isFinite(b.timeout_s) && b.timeout_s >= 5 && b.timeout_s <= 600)) return bad('timeout_s must be a number from 5 to 600');
  const spec = models.roles[b.role];
  const timeoutS = b.timeout_s ?? 120;
  const limit = envNum('AIGATE_PROMPT_CONCURRENCY', 2);
  if (promptActive >= limit) return promptReply(res, 429, { ok: false, error: 'too many prompt runs in flight' }, { 'retry-after': '10' });
  promptActive++;
  const ac = new AbortController();
  let finished; const done = new Promise((r) => { finished = r; });
  const run = { abort: () => ac.abort(), done };
  promptRuns.add(run);
  // client went away: kill a claude child. A codex run is NEVER cut short by a disconnect (it must finish and
  // sync its rotated login back); its answer is simply discarded.
  const onClose = () => { if (!res.writableFinished && spec.engine === 'claude') ac.abort(); };
  res.on('close', onClose);
  const t0 = Date.now();
  let account = '', owned = false;
  try {
    const excl = spec.engine === 'codex' ? new Set(codexBusy) : new Set(claudePool.status({ model: spec.model }).accounts.filter((a) => a.cooldown_until).map((a) => a.account));   // pool-known exhaustion for this model
    const { picked, tok, auth: picked_auth } = await pickAccount(spec.engine, { excl, ip, act: 'prompt-select' });
    if (!picked) {
      if (spec.engine === 'codex' && codexBusy.size) return promptReply(res, 429, { ok: false, error: 'codex account busy' }, { 'retry-after': '10' });
      return promptReply(res, 503, { ok: false, ...noneAvailable(spec.engine, { dry: false, host: '', ip, act: 'prompt-select', via: 'prompt' }) });
    }
    account = picked.account;
    let auth = picked_auth;
    if (spec.engine === 'codex') {
      // the token must outlive the run plus aigate's own refresh window: neither the codex binary nor aigate may
      // rotate the refresh-token family while the child holds a copy. Refresh BEFORE spawning when it would not.
      const need = CODEX.refreshAheadS() + timeoutS + KILL_GRACE_S;
      const cur = q.getAcct.get(account);
      if (cur && cur.token_exp != null && cur.token_exp - nowS() < need) {
        const rr = await refreshCodex(account, { staleAccess: auth.tokens.access_token });
        if (!rr.ok) return promptReply(res, 503, { ok: false, error: 'codex login too close to expiry for this run and the refresh failed' });
        auth = rr.auth;
      }
      if (codexBusy.has(account)) return promptReply(res, 429, { ok: false, error: 'codex account busy' }, { 'retry-after': '10' });
      codexBusy.add(account); owned = true;   // synchronous with the check above: no await in between
      // a refresh that began after selection may still be persisting its rotation: let it land, then hand the child what is stored NOW
      const late = codexInflight.get(account); if (late) await late.catch(() => {});
      const now_ = q.getAcct.get(account);
      auth = now_ && !now_.reauth_needed && !now_.refresh_unknown ? readCodexAuth(now_) : null;
      if (!auth) return promptReply(res, 503, { ok: false, error: 'codex login became unavailable before the run' });
    } else noteSelectable(1, { via: 'prompt' });
    logAccess(account, '', ip, 'prompt-select', 'ok');
    recordPrompt({ account, host: '', ip, cwd: 'prompt-api', model: spec.model, prompt: b.prompt });
    const r = await runPrompt({ engine: spec.engine, model: spec.model, serviceTier: spec.service_tier, prompt: b.prompt, system: b.system, timeoutS, signal: ac.signal, account, token: tok, auth },
      { leaseOpen: (scope) => promptLease(scope, account), leaseClose: (scope) => promptLease(scope, ''), syncBack: (a) => storeRotated(a, ip, account), rotationFailed: promptRotationFailed });
    const ms = Date.now() - t0;
    logAccess(account, '', ip, 'prompt', `ok ${b.role} ${spec.engine}:${spec.model} ${ms}ms`);
    if (res.writableEnded || res.destroyed) return;
    return promptReply(res, 200, { ok: true, role: b.role, engine: spec.engine, model: spec.model, served_model: r.served_model, account, text: r.text, usage: r.usage, duration_ms: ms });
  } catch (e) {
    const status = e instanceof PromptError ? e.status : 500;
    if (!(e instanceof PromptError)) console.error('[prompt] unexpected', String((e && e.message) || e));
    try {
      if (e && e.limited && account) { if (spec.engine === 'claude') coolClaudeModel(account, spec.model, 15, ip); else parkForLimit(account, 15, '', ip); }
      if (account) logAccess(account, '', ip, 'prompt', `fail ${b.role} ${status}`);
    } catch (e2) { console.error('[prompt] audit failed', String((e2 && e2.message) || e2)); }
    if (res.writableEnded || res.destroyed) return;
    return promptReply(res, status, { ok: false, error: e instanceof PromptError ? e.message : 'internal error' });
  } finally {
    if (owned) codexBusy.delete(account);   // every path, including a failed audit write, releases the account
    promptActive--;
    promptRuns.delete(run); finished();
    res.off('close', onClose);
  }
}

// ---- routes -------------------------------------------------------------
let transparentProxy;
const claudePool = await createClaudePool({ db, decrypt, pollMs: POLL_MS,
  maxAgeMs: envNum('AIGATE_CLAUDE_QUOTA_MAX_AGE_MS', 600000),
  getTrafficStore: () => transparentProxy?.traffic,
  upstream: () => process.env.AIGATE_TRANSPARENT_UPSTREAM_CLAUDE_CODE || process.env.AIGATE_PROXY_UPSTREAM_ANTHROPIC || 'https://api.anthropic.com' });
transparentProxy = await createTransparentProxy({ db, encrypt, decrypt, dbPath: DB_PATH, masterToken: TOKEN,
  sessionCookie: SESS_COOKIE, reqIp, authFail, authLocked, authOk, claudePool,
  recordUsage: event => recordProxyUsage(db, event) });
const server = http.createServer(async (req, res) => {
  // a malformed target ('//', protocol-relative) makes new URL throw; in an async
  // handler that's an unhandled rejection → socket hangs (pre-auth DoS). 404 it.
  let url; try { url = new URL(req.url, 'http://x'); } catch { res.writeHead(404); return res.end('not found'); }
  const p = url.pathname;

  // network gate (defense-in-depth, before anything else)
  if (!firewall.allows(reqIp(req))) {
    console.warn('[net] denied', reqIp(req), req.method, p);   // stderr only — unauth clients must not write DB rows
    return json(res, 403, { error: 'forbidden (network)' });
  }

  try { if (await transparentProxy.handle(req, res)) return; }
  catch { if (!res.headersSent) return json(res, 503, { error: 'proxy unavailable' }); res.destroy(); return; }
  if (req.aigateExpectContinue) res.writeContinue();

  // health probe (no bearer — supervisors/watchdog don't have it; still gated
  // by network, and loopback/docker healthchecks are always allowed). db-backed:
  // a wedged DB → 503 so the supervisor can restart us.
  if (req.method === 'GET' && (p === '/health' || p === '/healthz')) {
    try {
      db.prepare('SELECT 1').get();
      const all = q.listAccounts.all();
      // every pre-codex field keeps meaning CLAUDE (fleet autoheal keys on selectable) —
      // codex rows get their own codex_* counters below
      const accts = all.filter((a) => a.kind === 'claude');
      const codex = all.filter((a) => a.kind === 'codex');
      // same query /api/select uses — a hand-rolled filter here once ignored parked_until
      // and reported selectable>0 while select 503'd, so autoheal never restarted anything.
      const selectable = q.pickRanked.all('claude', CUTOFF).length;
      const { parked, reauth, disabled, over_cutoff } = tally(accts);
      // newest aigate-*.db backup mtime → age; numbers only, safe on this unauth endpoint
      let backup_age_s = null;
      if (existsSync(BACKUP_DIR)) {
        const mtimes = readdirSync(BACKUP_DIR)
          .filter((f) => /^aigate-\d{4}-\d{2}-\d{2}\.db$/.test(f))
          .map((f) => statSync(join(BACKUP_DIR, f)).mtimeMs);
        if (mtimes.length) backup_age_s = Math.round((Date.now() - Math.max(...mtimes)) / 1000);
      }
      return json(res, 200, { ok: true, uptime_s: Math.round(process.uptime()), accounts: accts.length, selectable,
        poll_age_s: q.pollAge.get().s, codex_poll_age_s: q.codexPollAge.get().s, backup_age_s, parked, reauth, disabled, over_cutoff,
        // last poller cycle health — surfaces poll degradation (all tokens erroring) that
        // usage staleness alone wouldn't flag; numbers only, safe on this unauth endpoint
        poll_ok: lastPoll.ok, poll_failed: lastPoll.failed.length,
        codex_accounts: codex.length, codex_selectable: q.pickRanked.all('codex', CUTOFF).length, codex_reauth: codex.reduce((n, a) => n + a.reauth_needed, 0), codex_refresh_unknown: codex.reduce((n, a) => n + a.refresh_unknown, 0) });
    } catch (e) {
      // unauth endpoint: log the detail, return a generic 503 (don't leak DB_PATH / SQLite internals)
      console.error('[health] db check failed', String((e && e.message) || e));
      return json(res, 503, { ok: false });
    }
  }

  // static dashboard (index gated at load; API gated per-request). /v1 is also excluded —
  // GET /v1/models would otherwise 404 in this branch before auth ever runs.
  if (req.method === 'GET' && !p.startsWith('/api') && !p.startsWith('/v1')) {
    // Retire standalone visual experiments into the single supported app shell.
    if (['/prism-vault.html', '/splat-attic.html', '/the-vault-watches-back.html', '/choir-lung.html'].includes(p)) {
      res.writeHead(302, { location: '/', 'Cache-Control': 'no-store' });
      return res.end();
    }
    const fp = safeStaticPath(PUBLIC, p === '/board' || p === '/board/' ? '/board.html' : p);
    // regular files only: GET // resolves to PUBLIC itself → readFile(dir) rejects
    // outside the try/catch → socket hangs forever (pre-auth DoS)
    try {
      if (fp && existsSync(fp) && statSync(fp).isFile()) {
        const data = await readFile(fp);
        const ext = extname(fp);
        const headers = { 'content-type': MIME[ext] || 'application/octet-stream' };
        if (ext === '.html') {
          headers['Cache-Control'] = 'no-cache';
          headers['X-Frame-Options'] = 'DENY';
          // dashboard is a single-file Vue app: inline <style>/<script> need 'unsafe-inline', the full Vue build
          // compiles in-DOM templates via new Function() so script-src also needs 'unsafe-eval';
          // WS needs explicit connect-src (CSP2 browsers don't match ws: against 'self')
          headers['Content-Security-Policy'] = "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; connect-src 'self' ws: wss:; img-src 'self' data:; frame-ancestors 'none'";
          headers['X-Content-Type-Options'] = 'nosniff';
        }
        res.writeHead(200, headers);
        return res.end(data);
      }
    } catch { /* file vanished between existsSync and read (deploy swapping public/) → 404, not a hung pre-auth socket */ }
    res.writeHead(404); return res.end('not found');
  }

  // brute-force throttle: the whole vault is behind one shared bearer, so an
  // unthrottled guess loop is free (and floods the log a line per attempt). Lock a
  // source IP out after too many fails in the window. Loopback is exempt (local tests
  // + the docker healthcheck path shouldn't be able to lock themselves out).
  const clientAddr = reqIp(req);
  if (authLocked(clientAddr)) { console.warn('[auth] locked', clientAddr); return json(res, 429, { error: 'too many auth failures — try again later' }); }

  // A public session probe lets the entry page boot without failed protected
  // requests or a pre-auth WebSocket. It never exposes vault contents.
  if (p === '/api/session' && req.method === 'GET') {
    return json(res, 200, { authenticated: authed(req), passwordEnabled: !!DASH_PW });
  }

  // dashboard password login → signed HttpOnly session cookie (no token in the browser).
  // Pre-auth on purpose, but throttled by the same lockout so a guess loop isn't free.
  if (p === '/api/login' && req.method === 'POST') {
    if (!DASH_PW) return json(res, 400, { error: 'password login not configured (set AIGATE_DASHBOARD_PASSWORD)' });
    const b = await body(req);
    if (b && b.__oversized) { res.writeHead(413, { 'content-type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', connection: 'close' }); return res.end(JSON.stringify({ error: 'body too large' })); }
    if (!tokenMatches(String((b && b.password) || ''), DASH_PW)) {
      authFail(clientAddr); console.error('[auth] bad dashboard password', clientAddr);
      return json(res, 401, { error: 'wrong password' });
    }
    authOk(clientAddr);
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    const cookie = `${SESS_COOKIE}=${signSession(SESS_SECRET, Date.now() + SESS_TTL_MS)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(SESS_TTL_MS / 1000)}${secure}`;
    res.writeHead(200, { 'content-type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'set-cookie': cookie });
    return res.end(JSON.stringify({ ok: true }));
  }
  if (p === '/api/logout' && req.method === 'POST') {
    res.writeHead(200, { 'content-type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'set-cookie': `${SESS_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0` });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (!authed(req)) {
    authFail(clientAddr); console.error('[auth] denied', clientAddr, req.method, p);
    // an Anthropic-protocol client (the real claude binary, or any Messages-API caller)
    // expects the Anthropic error envelope, not aigate's plain {error} shape
    if (p === '/v1/chat/completions' || p === '/v1/responses') return oerr(res, 401, 'unauthorized', 'authentication_error');
    if (p.startsWith('/v1')) return aerr(res, 401, 'authentication_error', 'unauthorized');
    return json(res, 401, { error: 'unauthorized' });
  }
  authOk(clientAddr);

  try {
    if (p === '/api/firewall') {
      if (req.method === 'GET') return json(res, 200, firewall.snapshot(clientAddr, req.socket.remoteAddress || ''));
      if (req.method !== 'PUT') { res.setHeader('Allow', 'GET, PUT'); return json(res, 405, { error: 'method not allowed' }); }
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return json(res, 400, { error: 'Send firewall settings as application/json.', code: 'invalid_policy' });
      const input = await body(req);
      if (input?.__oversized) {
        res.setHeader('Connection', 'close');
        return json(res, 413, { error: 'body too large', code: 'invalid_policy' });
      }
      // Another administrator may have revoked this caller while its body was
      // arriving. An already-started management request cannot restore access.
      if (!firewall.allows(clientAddr)) return json(res, 403, { error: 'forbidden (network)' });
      let event;
      try {
        firewall.update(input, { clientIp: clientAddr, audit: (policy) => {
          event = { account: null, host: '', ip: clientAddr, action: 'firewall', result: `updated revision=${policy.revision} enabled=${policy.enabled} rules=${policy.rules.length}` };
          q.insAccess.run(event.account, event.host, event.ip, event.action, event.result);
        } });
      } catch (error) {
        if (error instanceof FirewallError) return json(res, error.status, { error: error.message, code: error.code });
        throw error;
      }
      // Existing dashboard sockets must not continue receiving vault state once
      // their address is removed. In-flight ordinary HTTP streams may finish.
      for (const ws of wss.clients) if (!firewall.allows(ws.firewallClientIp)) ws.terminate();
      broadcast('access', event);
      return json(res, 200, firewall.snapshot(clientAddr, req.socket.remoteAddress || ''));
    }
    if (await transparentProxy.admin(req, res, url, { json, body })) return;
    // --- accounts / vault ---
    if (p === '/api/accounts' && req.method === 'GET')
      return json(res, 200, q.listAccounts.all());
    // --- human-readable usage per provider: GET /api/usage · /api/usage/claude · /api/usage/codex ---
    if ((p === '/api/usage' || p.startsWith('/api/usage/')) && req.method === 'GET') {
      const want = p === '/api/usage' ? null : p.slice('/api/usage/'.length);
      if (want !== null && want !== 'claude' && want !== 'codex' && want !== 'antigravity') return json(res, 404, { error: "unknown provider — use 'claude', 'codex' or 'antigravity'" });
      const now = Date.now();
      const win = (pct, reset, hidden) => hidden ? null
        : { pct, resets_in: resetsIn(reset, now), resets_at: reset == null ? null : new Date(reset * 1000).toISOString() };
      const out = { claude: [], codex: [], antigravity: agyRows() };
      for (const a of q.listAccounts.all()) {
        const kind = a.kind === 'codex' ? 'codex' : 'claude';
        const cutoff = a.cap_pct ?? CUTOFF;
        out[kind].push({
          account: a.account, label: a.label, plan: a.plan,
          status: a.disabled ? 'disabled' : a.reauth_needed ? 'reauth_needed' : a.refresh_unknown ? 'refresh_unknown' : a.parked ? 'parked'
            : kind === 'codex' && a.token_exp != null && a.token_exp * 1000 <= now ? 'token_expired'
            : claudeWorstUsage(a, Math.floor(now / 1000)) >= cutoff ? 'at_limit' : 'ok',
          cap_pct: a.cap_pct ?? null, cutoff,
          // Pro Codex plans have no short window (reset stays null) — hide it rather than show a fake 0%
          five_hour: win(a.five_hour_pct, a.five_hour_reset, kind === 'codex' && a.five_hour_reset == null),
          seven_day: win(a.seven_day_pct, a.seven_day_reset, false),
          usage_age_s: a.usage_age_s,
          ...(kind === 'claude' ? { has_full_login: a.has_full_login, oauth_expires_at: a.oauth_expires_at, oauth_reauth_needed: a.oauth_reauth_needed, oauth_refresh_unknown: a.oauth_refresh_unknown } : {}),
        });
      }
      return json(res, 200, want ? out[want] : out);
    }
    // --- Google Antigravity quota (pushed by the box that ran `agy usage`; aigate never calls Google) ---
    if (p === '/api/antigravity/usage' && req.method === 'POST') {
      const b = await body(req);
      if (b && b.__oversized) { res.writeHead(413, { 'content-type': 'application/json', connection: 'close' }); return res.end(JSON.stringify({ error: 'body too large' })); }
      const v = parseAgyBody(b);
      if (v.error) return json(res, 400, { error: v.error });
      q.upsertAgy.run(v.account, v.label, v.plan, JSON.stringify(v.windows));
      return json(res, 200, { ok: true, account: v.account, windows: v.windows.length });
    }
    if (p.startsWith('/api/antigravity/usage/') && req.method === 'DELETE') {
      const r = q.delAgy.run(decodeURIComponent(p.slice('/api/antigravity/usage/'.length)));
      return json(res, r.changes ? 200 : 404, { ok: r.changes > 0 });
    }
    if (p === '/api/accounts' && req.method === 'POST') {
      const b = await body(req);
      if (b && b.__oversized) { res.writeHead(413, { 'content-type': 'application/json', connection: 'close' }); return res.end(JSON.stringify({ error: 'body too large' })); }
      if (b.create_only !== undefined && typeof b.create_only !== 'boolean') return json(res, 400, { error: 'create_only must be boolean' });
      const writeAccount = (...values) => {
        try { return (b.create_only === true ? q.insertAccount : q.upsertAccount).run(...values); }
        catch (error) {
          // Node's SQLite extended error code for a PRIMARY KEY/UNIQUE conflict.
          // Let unrelated database errors follow the normal 500 path.
          if (b.create_only === true && (error.errcode === 1555 || error.errcode === 2067)) return null;
          throw error;
        }
      };
      if (b.cap_pct === null) return json(res, 400, { error: 'use PATCH /api/accounts/:name to clear a cap' });
      if (b.priority === null) return json(res, 400, { error: 'use PATCH /api/accounts/:name to clear a priority' });
      const cap = parseCap(b.cap_pct);
      if (cap.error) return json(res, 400, { error: cap.error });
      const prio = parsePriority(b.priority);
      if (prio.error) return json(res, 400, { error: prio.error });
      const kind = b.kind === undefined ? 'claude' : String(b.kind);
      if (kind !== 'claude' && kind !== 'codex') return json(res, 400, { error: "kind must be 'claude' or 'codex'" });
      if (kind === 'codex') {
        if (b.oauth_json !== undefined) return json(res, 400, { error: 'oauth_json is for kind=claude accounts' });
        // Codex rows carry the whole auth.json (it holds the refresh token aigate will rotate),
        // never a Claude setup-token — and the reverse for Claude, so a paste into the wrong
        // slot fails NOW instead of surfacing as a mystery reauth_needed.
        if (!b.account || b.auth_json == null || b.auth_json === '') return json(res, 400, { error: 'account + auth_json required for kind=codex' });
        if (b.setup_token !== undefined) return json(res, 400, { error: 'setup_token is for Claude accounts — send auth_json for kind=codex' });
        if (/[/\s]/.test(String(b.account))) return json(res, 400, { error: 'account name cannot contain spaces or slashes' });
        let raw = b.auth_json;
        if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { return json(res, 400, { error: 'auth_json is not valid JSON' }); } }
        const n = normalizeCodexAuth(raw);
        if (n.error) return json(res, 400, { error: n.error });
        const prior = q.getAcct.get(b.account);
        if (prior && prior.kind !== 'codex') return json(res, 409, { error: 'account ' + b.account + ' already exists as a Claude account' });
        // sync finds the row by account_id — two rows sharing one would make that ambiguous
        const dup = q.codexByExt.get(n.account_id);
        if (dup && dup.account !== b.account) return json(res, 409, { error: 'that ChatGPT account is already vaulted as ' + dup.account });
        if (prior && codexInflight.has(b.account)) return json(res, 409, { error: 'a refresh is in flight for ' + b.account + ' — retry in a moment' });
        if (prior && codexBusy.has(b.account)) return json(res, 409, { error: 'a prompt run holds ' + b.account + ' — retry in a moment' });
        const priorityArg = prior && b.priority === undefined ? prior.priority : (prio.value ?? 0);
        const written = durably(() => writeAccount(b.account, encrypt(JSON.stringify(n.auth)), b.label || n.email || '', 'codex', n.plan, n.exp, n.account_id, cap.value, priorityArg));
        if (written === null) return json(res, 409, { error: 'account ' + b.account + ' already exists' });
        ledgerNote(n.auth);
        logAccess(b.account, '', reqIp(req), prior ? 'account-overwrite' : 'account-add', b.label || n.email || '');
        if (b.cap_pct !== undefined) logAccess(b.account, '', reqIp(req), 'account-cap', `cap ${cap.value}%`);
        if (b.priority !== undefined) logAccess(b.account, '', reqIp(req), 'account-priority', `priority ${prio.value}`);
        broadcast('accounts', q.listAccounts.all());
        return json(res, 200, { ok: true, account: b.account, kind: 'codex', email: n.email, plan: n.plan });
      }
      if (b.auth_json !== undefined) return json(res, 400, { error: 'auth_json is for kind=codex accounts — Claude accounts take setup_token' });
      let oauth;
      if (b.oauth_json !== undefined) {
        oauth = normalizeClaudeOauth(b.oauth_json);
        if (oauth.error) return json(res, 400, { error: oauth.error });
      }
      if (!b.account) return json(res, 400, { error: 'account + setup_token required' });
      if (claudeOauthInflight.has(b.account)) return json(res, 409, { error: 'a refresh is in flight — retry in a moment' });
      const existing = q.getToken.get(b.account);
      if (!b.setup_token && !(oauth && existing?.kind === 'claude')) return json(res, 400, { error: 'account + setup_token required for a new account' });
      if (oauth && existing?.kind === 'claude' && b.setup_token === undefined) {
        if (b.create_only) return json(res, 409, { error: 'account already exists' });
        saveClaudeOauth(b.account, oauth.auth);
        logAccess(b.account, '', reqIp(req), 'claude-oauth-import', 'ok');
        broadcast('accounts', q.listAccounts.all());
        return json(res, 200, { ok: true });
      }
      // a name with '/' or whitespace breaks the /api/accounts/<name>/<verb> path
      // parsing (split('/')[3]) and can't be targeted for disable/refresh/delete.
      if (/[/\s]/.test(String(b.account))) return json(res, 400, { error: 'account name cannot contain spaces or slashes' });
      // the browser "Authentication Code" (code#state) paste vaults fine and only surfaces
      // ~10min later as a mystery reauth_needed when the poller 401s — reject it NOW
      const tok = String(b.setup_token).trim();
      if (!tok || /#|\s/.test(tok))
        return json(res, 400, { error: "that looks like the browser Authentication Code (code#state) — send the sk-ant-oat01-… line the TERMINAL prints after 'claude setup-token'" });
      const priorRow = q.getToken.get(b.account);   // BEFORE upsert — overwrite vs add
      if (priorRow && priorRow.kind === 'codex') return json(res, 409, { error: 'account ' + b.account + ' already exists as a Codex account' });
      const existed = !!priorRow;
      const priorityArg = existed && b.priority === undefined ? priorRow.priority : (prio.value ?? 0);
      const written = durably(() => {
        db.exec('BEGIN IMMEDIATE');
        try {
          const result = writeAccount(b.account, encrypt(tok), b.label || '', 'claude', null, null, null, cap.value, priorityArg);
          if (result !== null && oauth) saveClaudeOauth(b.account, oauth.auth, false);
          db.exec('COMMIT');
          return result;
        } catch (e) { db.exec('ROLLBACK'); throw e; }
      });
      if (written === null) return json(res, 409, { error: 'account ' + b.account + ' already exists' });
      logAccess(b.account, '', reqIp(req), existed ? 'account-overwrite' : 'account-add', b.label || '');
      if (b.cap_pct !== undefined) logAccess(b.account, '', reqIp(req), 'account-cap', `cap ${cap.value}%`);
      if (b.priority !== undefined) logAccess(b.account, '', reqIp(req), 'account-priority', `priority ${prio.value}`);
      broadcast('accounts', q.listAccounts.all());
      return json(res, 200, tok.startsWith('sk-ant-') ? { ok: true }
        : { ok: true, warning: "doesn't look like a setup token (sk-ant-…)" });
    }
    // --- provider catalog (see src/providers.js) for the add-key dropdown ---
    if (p === '/api/providers' && req.method === 'GET')
      return json(res, 200, PROVIDERS);

    // --- provider API key registry (encrypted at rest; list never returns secrets) ---
    if (p === '/api/keys' && req.method === 'GET')
      return json(res, 200, q.listKeys.all());
    // ponytail: READ-ONLY by design — reports provider key counts + Claude selectability, NEVER meters/holds/
    // forwards a request. Putting aigate in a provider's request path stays unbuilt until the secure-proxy ring
    // earns it. Path MUST be '/api/capabilities' ('/capabilities' would hit the static branch and 404.)
    if (p === '/api/capabilities' && req.method === 'GET') {
      const providers = {};
      for (const r of q.capabilities.all()) providers[r.provider] = { keys: r.keys, label: r.label, last_checked: r.last_checked };
      return json(res, 200, { version: VERSION, cutoff: CUTOFF, providers, claude: { selectable: q.pickRanked.all('claude', CUTOFF).length, accounts: q.listAccounts.all().filter((a) => a.kind === 'claude').length } });
    }
    // on-demand liveness check for ONE key (mirror of /api/accounts/:name/refresh)
    if (p.startsWith('/api/keys/') && p.endsWith('/refresh') && req.method === 'POST') {
      const row = q.getKeyRow.get(Number(p.split('/')[3]));
      if (!row) return json(res, 404, { error: 'unknown key id' });
      let key; try { key = decrypt(row.key_enc); } catch { return json(res, 500, { error: 'decrypt failed' }); }
      const chk = await checkProviderKey(PROVIDER_BY_ID.get(row.provider), key);
      if (chk.skip) return json(res, 200, { id: row.id, provider: row.provider, checked: false, note: 'no liveness probe for this provider' });
      if (chk.error) return json(res, 502, { id: row.id, provider: row.provider, error: chk.error });  // network blip → status untouched
      q.setKeyStatus.run(chk.alive ? 'working' : 'dead', row.id);
      logAccess(row.provider, '', reqIp(req), 'key-refresh', chk.alive ? 'working' : `dead (${chk.status})`);
      broadcast('keys', q.listKeys.all());
      return json(res, 200, { id: row.id, provider: row.provider, checked: true, alive: chk.alive, status: chk.status });
    }
    // fetch the newest working key for a provider (bearer-gated, audited) — used
    // by clients/skills that need the actual secret to call the provider. ?exclude=
    // <hint,hint> lets a client whose key just 401'd retry the next working key.
    if (p.startsWith('/api/keys/') && req.method === 'GET') {
      // normalize like POST does — 'Brave ' vs 'brave' must not silently 404 hydrate
      const provider = decodeURIComponent(p.split('/').pop()).trim().toLowerCase();
      const excl = new Set((url.searchParams.get('exclude') || '').split(',').map((s) => s.trim()).filter(Boolean));
      const row = q.rankedKeys.all(provider).find((r) => !excl.has(r.key_hint));
      if (!row) return json(res, 404, { error: 'no working key for ' + provider });
      // decrypt BEFORE the audit — a 'key ok' row written ahead of a decrypt that
      // then throws makes the vault's audit trail claim a handout that never happened.
      const host = url.searchParams.get('host') || '';
      let key; try { key = decrypt(row.key_enc); } catch {
        logAccess(provider, host, reqIp(req), 'key', 'decrypt-fail');
        return json(res, 500, { error: 'decrypt failed' });
      }
      logAccess(provider, host, reqIp(req), 'key', 'ok');
      return json(res, 200, { provider, label: row.label, key, key_hint: row.key_hint });
    }
    // bulk import: [{provider,key,label}] or {keys:[...]} — vault many at once, one row per
    // result so a bad entry doesn't sink the batch. (must be tested before the singular POST)
    if (p === '/api/keys/import' && req.method === 'POST') {
      const b = await body(req);
      if (b && b.__oversized) { res.writeHead(413, { 'content-type': 'application/json', connection: 'close' }); return res.end(JSON.stringify({ error: 'body too large' })); }
      const items = Array.isArray(b) ? b : (Array.isArray(b.keys) ? b.keys : null);
      if (!items) return json(res, 400, { error: 'body must be an array of {provider,key,label} or {keys:[...]}' });
      if (items.length > 200) return json(res, 400, { error: 'too many keys in one import (max 200)' });
      const results = items.map((it) => {
        const r = vaultOneKey(it);
        return { provider: String((it && it.provider) || '').trim().toLowerCase(), ok: !r.error, error: r.error, warning: r.warning };
      });
      const added = results.filter((r) => r.ok).length;
      if (added) { logAccess('*', '', reqIp(req), 'key-import', `${added}/${items.length}`); broadcast('keys', q.listKeys.all()); }
      return json(res, 200, { imported: added, total: items.length, results });
    }
    if (p === '/api/keys' && req.method === 'POST') {
      const _b = await body(req);
      if (_b && _b.__oversized) { res.writeHead(413, { 'content-type': 'application/json', connection: 'close' }); return res.end(JSON.stringify({ error: 'body too large' })); }
      const r = vaultOneKey(_b);
      if (r.error) return json(res, 400, { error: r.error });
      logAccess(r.provider, '', reqIp(req), 'key-add', r.hint);
      broadcast('keys', q.listKeys.all());
      return json(res, 200, r);
    }
    if (p.startsWith('/api/keys/') && req.method === 'DELETE') {
      // RETURNING: a typo'd id used to no-op with {ok:true} — surface it as a 404
      const dead = q.delKey.get(Number(p.split('/').pop()));
      if (!dead) return json(res, 404, { error: 'unknown key id' });
      db.prepare('DELETE FROM proxy_clients WHERE key_id=?').run(Number(p.split('/').pop()));
      logAccess(dead.provider, '', reqIp(req), 'key-delete', dead.key_hint);
      broadcast('keys', q.listKeys.all());
      return json(res, 200, { ok: true });
    }
    if (p.startsWith('/api/accounts/') && req.method === 'DELETE') {
      const name = decodeURIComponent(p.split('/').pop());
      if (codexInflight.has(name) || claudeOauthInflight.has(name)) return json(res, 409, { error: 'a refresh is in flight for ' + name + ' — retry in a moment' });
      if (codexBusy.has(name)) return json(res, 409, { error: 'a prompt run holds ' + name + ' — retry in a moment' });
      const dead = q.delAccount.get(name);
      if (!dead) return json(res, 404, { error: 'unknown account' });
      claudePool.forgetAccount(name);
      logAccess(name, '', reqIp(req), 'account-delete', dead.label);
      broadcast('accounts', q.listAccounts.all());
      return json(res, 200, { ok: true });
    }
    // rename/relabel — backs the dashboard's per-card edit pill. The label lives on the
    // account ROW (not the name), so a rename rewrites name+label in one UPDATE: the label
    // survives the rename and the encrypted token is never touched by it.
    if (p.startsWith('/api/accounts/') && req.method === 'PATCH') {
      const name = decodeURIComponent(p.split('/')[3]); const b = await body(req);
      if (b && b.__oversized) { res.writeHead(413, { 'content-type': 'application/json', connection: 'close' }); return res.end(JSON.stringify({ error: 'body too large' })); }
      const row = q.getAccount.get(name);
      if (!row) return json(res, 404, { error: 'unknown account ' + name });
      const newName = b.account === undefined ? name : String(b.account).trim();
      // same constraint as POST /api/accounts — '/' or whitespace in a name breaks the
      // /api/accounts/<name>/<verb> path parsing (split('/')[3]) for every verb route.
      if (!newName || /[/\s]/.test(newName)) return json(res, 400, { error: 'account name cannot contain spaces or slashes' });
      if (newName !== name && q.getAccount.get(newName)) return json(res, 409, { error: 'account ' + newName + ' already exists' });
      // the in-flight refresh persists its rotation by NAME — renaming under it would lose the token
      if ((newName !== name && codexInflight.has(name)) || claudeOauthInflight.has(name)) return json(res, 409, { error: 'a refresh is in flight for ' + name + ' — retry in a moment' });
      if (newName !== name && codexBusy.has(name)) return json(res, 409, { error: 'a prompt run holds ' + name + ' — retry in a moment' });
      const capSent = b.cap_pct !== undefined;
      const cap = parseCap(b.cap_pct);
      if (cap.error) return json(res, 400, { error: cap.error });
      const prioritySent = b.priority !== undefined;
      const prio = parsePriority(b.priority);
      if (prio.error) return json(res, 400, { error: prio.error });
      let oauth;
      if (b.oauth_json !== undefined) {
        if (row.kind !== 'claude') return json(res, 400, { error: 'oauth_json is for kind=claude accounts' });
        oauth = normalizeClaudeOauth(b.oauth_json);
        if (oauth.error) return json(res, 400, { error: oauth.error });
      }
      if (b.account === undefined && b.label === undefined && !oauth && !capSent && !prioritySent) return json(res, 400, { error: 'nothing to update' });
      const label = b.label === undefined ? row.label : String(b.label);
      // .changes guard like the sibling mutation routes: deleted between our read and the
      // UPDATE (TOCTOU) must 404, not return {ok:true} over a silent no-op.
      const updated = durably(() => {
        db.exec('BEGIN IMMEDIATE');
        try {
          if (oauth) saveClaudeOauth(name, oauth.auth, false);
          const result = newName === name ? q.updateAccount.run(newName, label, name)
            : claudePool.renameAccount(name, newName, { label });
          if (capSent && result.changes) q.setCap.run(cap.value, newName);
          if (prioritySent && result.changes) q.setPriority.run(prio.value ?? 0, newName);
          db.exec('COMMIT');
          return result;
        } catch (error) { db.exec('ROLLBACK'); throw error; }
      });
      if (updated.changes === 0) return json(res, 404, { error: 'unknown account ' + name });
      if (newName !== name || label !== row.label || oauth)
        logAccess(newName, '', reqIp(req), 'account-rename', name === newName ? 'label update' : name + ' → ' + newName);
      if (capSent) logAccess(newName, '', reqIp(req), 'account-cap', cap.value == null ? 'cap cleared' : `cap ${cap.value}%`);
      if (prioritySent) logAccess(newName, '', reqIp(req), 'account-priority', prio.value == null ? 'priority cleared' : `priority ${prio.value}`);
      broadcast('accounts', q.listAccounts.all());
      return json(res, 200, { ok: true, account: newName, label, ...(capSent ? { cap_pct: cap.value } : {}), ...(prioritySent ? { priority: prio.value ?? 0 } : {}) });
    }
    if (p.startsWith('/api/accounts/') && p.endsWith('/disabled') && req.method === 'POST') {
      const name = decodeURIComponent(p.split('/')[3]); const b = await body(req);
      if (b && b.__oversized) { res.writeHead(413, { 'content-type': 'application/json', connection: 'close' }); return res.end(JSON.stringify({ error: 'body too large' })); }
      // check .changes like the sibling mutation routes — disabling an unknown/typo'd
      // account used to no-op yet still return {ok:true} + broadcast, hiding the miss.
      if (!b || typeof b.disabled !== 'boolean') return json(res, 400, { error: 'disabled must be true or false' });
      if (q.setDisabled.run(b.disabled ? 1 : 0, name).changes === 0) return json(res, 404, { error: 'unknown account ' + name });
      logAccess(name, '', reqIp(req), b.disabled ? 'account-disable' : 'account-enable', 'ok');
      broadcast('accounts', q.listAccounts.all());
      return json(res, 200, { ok: true });
    }
    // poll ONE account's real headroom RIGHT NOW (not the 10-min cache) so a client can
    // decide, on session exit, whether it's exhausted and should switch accounts.
    if (p.startsWith('/api/accounts/') && p.endsWith('/refresh') && req.method === 'POST') {
      const name = decodeURIComponent(p.split('/')[3]);
      const row = q.getToken.get(name);
      if (!row || !row.token_enc) return json(res, 404, { error: 'unknown account' });
      let tok; try { tok = decrypt(row.token_enc); } catch { return json(res, 500, { error: 'decrypt failed' }); }
      let r;
      if (row.kind === 'codex') {
        let auth; try { auth = JSON.parse(tok); } catch { return json(res, 500, { error: 'decrypt failed' }); }
        const cx = q.getAcct.get(name);
        // ?force=1 = explicit operator override: lift the refresh_unknown halt, then poll normally
        if (url.searchParams.get('force') === '1' && cx && cx.refresh_unknown) {
          durably(() => q.setRefreshUnknown.run(0, name));
          logAccess(name, '', reqIp(req), 'codex-refresh', 'refresh_unknown cleared (force)');
        }
        r = await pollCodexUsage(name, auth, { noRefresh: !!(cx && (cx.disabled || cx.reauth_needed)) });
      } else r = await claudePool.refreshAccount(name);   // same captured probe as the automatic poller
      // poll failure (timeout/outage) → 502, DB untouched — a 200 {alive:true,maxed:0} here
      // would read as "healthy and empty" exactly when the client must keep-or-switch
      if (r.error) return json(res, 502, { account: name, error: r.error });
      broadcast('accounts', q.listAccounts.all());
      const worst = Math.max(Number(r.five ?? 0), Number(r.seven ?? 0), Number(r.model_scope_pct ?? 0));
      return json(res, 200, { account: name, five: r.five ?? null, seven: r.seven ?? null, model_scope_pct: r.model_scope_pct ?? null,
        alive: r.alive !== false, maxed: worst >= (q.getAcct.get(name)?.cap_pct ?? CUTOFF) ? 1 : 0 });
    }

    // --- the selector: hand out the best account's token (audited) ---
    // ?exclude=a,b lets a client retry past an account that just hit its limit.
    // ?kind=codex selects from the ChatGPT pool (default/claude = the original contract,
    // byte-compatible plus additive usage fields). ?dry=1 reports the would-be pick WITHOUT a
    // credential and audits 'select-dry', so a client can ask "who's next?" without a handout.
    if (p === '/api/select' && req.method === 'GET') {
      const host = url.searchParams.get('host') || '', ip = reqIp(req);
      const kind = url.searchParams.get('kind') || 'claude';
      if (kind !== 'claude' && kind !== 'codex') return json(res, 400, { error: "kind must be 'claude' or 'codex'" });
      const full = url.searchParams.get('full') === '1';
      if (full && kind !== 'claude') return json(res, 400, { error: 'full=1 is for kind=claude only' });
      const dry = url.searchParams.get('dry') === '1';
      const act = dry ? 'select-dry' : 'select';
      const excl = new Set((url.searchParams.get('exclude') || '').split(',').map((s) => s.trim()).filter(Boolean));
      const usageOf = (r) => ({ five_hour_pct: r.five_hour_pct, seven_day_pct: r.seven_day_pct, five_hour_reset: r.five_hour_reset, seven_day_reset: r.seven_day_reset, model_scope_pct: r.model_scope_pct, model_scope_reset: r.model_scope_reset });
      const { picked, tok, auth } = await pickAccount(kind, { excl, dry, host, ip, act });
      if (!picked) return json(res, 503, noneAvailable(kind, { dry, host, ip, act }));
      if (kind === 'claude' && !dry) noteSelectable(1, { via: 'select' });   // a real handout means selection is up → clears the outage latch
      logAccess(picked.account, host, ip, act, 'ok');
      if (dry) return json(res, 200, { account: picked.account, kind, dry: true, plan: picked.plan, ...usageOf(picked) });
      if (kind === 'codex') {
        const cur = q.getAcct.get(picked.account) || picked;   // post-refresh exp/plan, not the pre-refresh rank row
        return json(res, 200, { account: picked.account, kind: 'codex', auth_json: auth, plan: cur.plan, token_exp: cur.token_exp, ...usageOf(cur) });
      }
      let extra = {};
      if (full) {
        try { extra = await claudeOauthFresh(picked.account); }
        catch { extra = { full_unavailable: 'refresh_unknown' }; }
      }
      return json(res, 200, { account: picked.account, setup_token: tok, ...extra, ...usageOf(picked) });
    }
    // keeper read: hand a box the vault's CURRENT auth.json for its account so a long-lived
    // codex reloads the rotated token instead of spending a dead one. Never picks, refreshes or parks.
    if (p === '/api/codex/auth' && req.method === 'GET') {
      const host = url.searchParams.get('host') || '', ip = reqIp(req);
      const accountId = url.searchParams.get('account_id') || '';
      if (!accountId) return json(res, 400, { error: 'account_id required' });
      const row = q.codexKeep.get(accountId);
      if (!row) { logAccess(null, host, ip, 'codex-keep', '404'); return json(res, 404, { error: 'no codex account for that account_id' }); }
      let auth; try { auth = JSON.parse(decrypt(row.token_enc)); } catch { return json(res, 500, { error: 'decrypt failed' }); }
      logAccess(row.account, host, ip, 'codex-keep', 'ok');
      return json(res, 200, { account: row.account, kind: 'codex', auth_json: auth, last_refresh: auth.last_refresh, token_exp: row.token_exp, reauth_needed: row.reauth_needed, refresh_unknown: row.refresh_unknown, disabled: row.disabled });
    }
    // sync a client's own Codex login back into the vault: when the desktop app (or a
    // `codex login`) rotated the family under us, our stored refresh token is dead — accept
    // the newer one. Applied only if its refresh_token differs AND last_refresh is newer.
    if (p === '/api/codex/sync' && req.method === 'POST') {
      const b = await body(req);
      if (b && b.__oversized) { res.writeHead(413, { 'content-type': 'application/json', connection: 'close' }); return res.end(JSON.stringify({ error: 'body too large' })); }
      let raw = b.auth_json;
      if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { return json(res, 400, { error: 'auth_json is not valid JSON' }); } }
      const r = applyCodexSync(raw, reqIp(req));
      return r.error ? json(res, r.code, { error: r.error }) : json(res, 200, { ok: true, applied: r.applied, reason: r.reason });
    }
    // --- prompt API: only exists when AIGATE_PROMPT_API=1, else it falls through to the 404 like any unknown path ---
    if (promptApiOn() && ((p === '/api/prompt' && req.method === 'POST') || (p === '/api/models' && req.method === 'GET')))
      return await handlePrompt(req, res, p);   // awaited so a throw before its own try reaches the 500 catch below
    // client hit an over-limit/unavailable account → PARK it for a TTL (default 15m) so
    // the next select skips it, WITHOUT clobbering its real usage; the poller keeps the %
    // honest and it auto-recovers when parked_until passes. ?minutes overrides the TTL.
    if (p === '/api/events/limit' && req.method === 'POST') {
      const b = await body(req);
      if (b && b.__oversized) { res.writeHead(413, { 'content-type': 'application/json', connection: 'close' }); return res.end(JSON.stringify({ error: 'body too large' })); }
      if (!b.account) return json(res, 400, { error: 'account required' });
      const mins = Math.min(Math.max(Number(b.minutes) || 15, 1), 360);
      // a mistyped/stale account matches zero rows — {ok:true} there means selection
      // keeps running on stale data while the client thinks it reported fine.
      const until = parkForLimit(b.account, mins, b.host || '', reqIp(req));
      if (until === null) return json(res, 404, { error: 'unknown account ' + b.account });
      // read back so the caller can display/log the actual expiry
      return json(res, 200, { ok: true, parked_minutes: mins, parked_until: until });
    }

    // --- event ingest (from the fleet's hooks) ---
    if (p === '/api/events/prompt' && req.method === 'POST') {
      const b = await body(req);
      // an oversized body was dropped to a sentinel — say so (413) instead of silently
      // writing a hollow row of empty defaults under a 200 the client reads as "logged".
      // Connection:close — we paused mid-body, so the socket has unread bytes that would
      // poison a keep-alive reuse (ECONNRESET on the NEXT request); close it cleanly.
      if (b.__oversized) { res.writeHead(413, { 'content-type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', connection: 'close' }); return res.end(JSON.stringify({ error: 'payload too large' })); }
      for (const f of ['account', 'host', 'cwd', 'model'])
        if (b[f] != null && typeof b[f] !== 'string') return json(res, 400, { error: f + ' must be a string' });
      // store scrubbed + truncated: every read already substr's to 400 — never retain full prompts
      recordPrompt({ account: b.account, host: b.host, ip: reqIp(req), cwd: b.cwd, model: b.model, prompt: b.prompt, tokens: b.tokens });
      return json(res, 200, { ok: true });
    }
    if (p === '/api/events/usage' && req.method === 'POST') {
      const b = await body(req);
      if (b && b.__oversized) { res.writeHead(413, { 'content-type': 'application/json', connection: 'close' }); return res.end(JSON.stringify({ error: 'body too large' })); }
      if (!b.account) return json(res, 400, { error: 'account required' });
      // omitted / null / non-numeric → NULL so updUsage's COALESCE keeps the stored window; a number outside 0..100 is rejected (a negative would rank the account top pick)
      const pct = (v) => (v === null || v === undefined || v === '' || typeof v === 'boolean' || !Number.isFinite(+v)) ? null : +v;
      const five = pct(b.five_hour_pct), seven = pct(b.seven_day_pct);
      if ([five, seven].some((v) => v !== null && (v < 0 || v > 100)))
        return json(res, 400, { error: 'five_hour_pct and seven_day_pct must be between 0 and 100' });
      if (q.updUsage.run(five, seven, b.account).changes === 0)
        return json(res, 404, { error: 'unknown account ' + b.account });
      broadcast('accounts', q.listAccounts.all());
      return json(res, 200, { ok: true });
    }

    // --- read models for the dashboard ---
    // clamp [1,1000]: SQLite reads a negative LIMIT as unbounded, so -1 must not dump the whole log; 0 → 1 not 100.
    if (p === '/api/logs' && req.method === 'GET')
      return json(res, 200, q.recentReq.all(clampLimit(url.searchParams.get('limit'))));
    // audit trail read path (access_log holds only hints/labels/actions, never secrets)
    if (p === '/api/access' && req.method === 'GET')
      return json(res, 200, q.recentAccess.all(clampLimit(url.searchParams.get('limit'))));
    if (p === '/api/stats' && req.method === 'GET') {
      const by_host_1h = q.statByHost1h.all().map((r) => ({
        ...r, rps: +(r.requests / 3600).toFixed(3), tps: +(r.tokens / 3600).toFixed(2),
      }));
      return json(res, 200, { by_host: q.statByHost.all(), by_host_1h, accounts: q.listAccounts.all(), antigravity: agyRows() });
    }

    // Prometheus text exposition (bearer-gated; the fleet already scrapes Prometheus, so
    // it can alert on 0 selectable / rising decrypt or poll failures). Numbers only.
    if (p === '/api/metrics' && req.method === 'GET') {
      const all = q.listAccounts.all();
      const accts = all.filter((a) => a.kind === 'claude');
      const { parked, reauth, disabled, over_cutoff } = tally(accts);
      const keyc = Object.fromEntries(q.keyStatusCounts.all().map((r) => [r.status || 'unknown', r.c]));
      const L = [
        '# aigate metrics',
        `aigate_uptime_seconds ${Math.round(process.uptime())}`,
        `aigate_accounts_total ${accts.length}`,
        `aigate_selectable ${q.pickRanked.all('claude', CUTOFF).length}`,
        `aigate_codex_accounts_total ${all.length - accts.length}`,
        `aigate_codex_selectable ${q.pickRanked.all('codex', CUTOFF).length}`,
        `aigate_accounts_parked ${parked}`,
        `aigate_accounts_reauth ${reauth}`,
        `aigate_accounts_disabled ${disabled}`,
        `aigate_accounts_over_cutoff ${over_cutoff}`,
        `aigate_poll_ok ${lastPoll.ok}`,
        `aigate_poll_failed ${lastPoll.failed.length}`,
        `aigate_provider_keys_working ${keyc.working || 0}`,
        `aigate_provider_keys_dead ${keyc.dead || 0}`,
        `aigate_auth_locked_ips ${[...authFails.values()].filter((e) => e.until > Date.now()).length}`,
      ];
      res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
      return res.end(L.join('\n') + '\n');
    }

    // --- kanban board: cards carry a prompt; fleet workers claim over HTTP, run
    // `ai -p` (the account-rotating wrapper, official claude binary, never relayed
    // through here) and post the result back. SQLite is the single source of truth. ---
    if (p === '/api/board' && req.method === 'GET')
      return json(res, 200, q.listCards.all());
    if (p === '/api/board' && req.method === 'POST') {
      const b = await body(req);
      if (b.__oversized) { res.writeHead(413, { 'content-type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', connection: 'close' }); return res.end(JSON.stringify({ error: 'body too large' })); }
      const prompt = String(b.prompt || '').trim();
      if (!prompt) return json(res, 400, { error: 'prompt required' });
      const effort = ['low', 'medium', 'high', 'max'].includes(b.effort) ? b.effort : 'medium';
      const card = q.insertCard.get(String(b.title || '').slice(0, 200), String(b.cwd || '').slice(0, 1000),
        String(b.model || '').slice(0, 80), effort, String(b.host || '').slice(0, 120), prompt, q.maxCardPos.get().m + 1);
      broadcast('board', q.listCards.all());
      return json(res, 200, card);
    }
    // live worker boxes (for the create-modal host picker)
    if (p === '/api/board/hosts' && req.method === 'GET')
      return json(res, 200, liveHosts());
    // full worker roster for the bottom activity panel: who's online, on what card, doing what
    if (p === '/api/board/workers' && req.method === 'GET') {
      sweepWorkers(); const now = Date.now();
      return json(res, 200, [...workers.entries()].filter(([, w]) => now - w.lastSeen < 60000)
        .map(([id, w]) => ({ worker: id, host: w.host || '?', cardId: w.cardId || null, activity: w.activity || null, ageMs: now - w.lastSeen, idle: !w.cardId })));
    }
    // streamed activity heartbeat from a running worker (tool/thinking) — keeps it "live" + fresh
    if (p === '/api/board/activity' && req.method === 'POST') {
      const b = await body(req);
      if (b && b.__oversized) { res.writeHead(413, { 'content-type': 'application/json', connection: 'close' }); return res.end(JSON.stringify({ error: 'body too large' })); }
      const worker = String(b.worker || reqIp(req)).slice(0, 120);
      const w = workers.get(worker) || {};
      w.host = shortHost(String(b.host || w.host || '').slice(0, 120));
      w.cardId = Number(b.cardId) || w.cardId || null;
      w.activity = String(b.activity || '').slice(0, 100);
      w.actTs = w.lastSeen = Date.now();
      workers.set(worker, w);
      return json(res, 200, { ok: true });
    }
    // atomic claim of the next todo card for THIS worker's box (204 = nothing for it).
    if (p === '/api/board/claim' && req.method === 'POST') {
      const b = await body(req);
      if (b && b.__oversized) { res.writeHead(413, { 'content-type': 'application/json', connection: 'close' }); return res.end(JSON.stringify({ error: 'body too large' })); }
      const host = shortHost(String(b.host || '').slice(0, 120));
      const worker = String(b.worker || reqIp(req)).slice(0, 120);
      const w = workers.get(worker) || {};
      w.host = host || w.host || ''; w.lastSeen = Date.now();
      const card = q.claimNext.get(worker, host);
      if (card) { w.cardId = card.id; w.activity = 'claimed'; w.actTs = Date.now(); }
      else { w.cardId = null; w.activity = null; }
      workers.set(worker, w);
      if (!card) { res.writeHead(204); return res.end(); }
      logAccess('board', card.worker || '', reqIp(req), 'claim', `card ${card.id}`);
      broadcast('board', q.listCards.all());
      return json(res, 200, { id: card.id, prompt: card.prompt, cwd: card.cwd, model: card.model, effort: card.effort, session_id: card.session_id });
    }
    // drag-to-reorder the Todo queue: {ids:[...]} in the desired order → position = array index.
    // One request, one broadcast (vs N PATCHes) so the board doesn't flicker mid-drag.
    if (p === '/api/board/reorder' && req.method === 'POST') {
      const b = await body(req);
      if (b && b.__oversized) { res.writeHead(413, { 'content-type': 'application/json', connection: 'close' }); return res.end(JSON.stringify({ error: 'body too large' })); }
      if (!Array.isArray(b.ids)) return json(res, 400, { error: 'ids array required' });
      b.ids.forEach((id, i) => q.setCardPos.run(i, Number(id)));
      broadcast('board', q.listCards.all());
      return json(res, 200, { ok: true, reordered: b.ids.length });
    }
    // worker returns Claude's output → append the turn, store session id (--resume continuity), flip done/error
    if (p.startsWith('/api/board/') && p.endsWith('/result') && req.method === 'POST') {
      const id = Number(p.split('/')[3]);
      const cur = q.getCard.get(id);
      if (!cur) return json(res, 404, { error: 'unknown card ' + id });
      const b = await body(req);
      if (b.__oversized) { res.writeHead(413, { 'content-type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', connection: 'close' }); return res.end(JSON.stringify({ error: 'body too large' })); }
      const ok = b.ok !== false && !b.error;
      let turns; try { turns = JSON.parse(cur.turns || '[]'); } catch { turns = []; }
      turns.push({ prompt: cur.prompt, summary: b.result != null ? String(b.result) : '', ok, ts: new Date().toISOString() });
      const card = q.finishCard.get(ok ? 'done' : 'error', JSON.stringify(turns),
        b.session_id ? String(b.session_id).slice(0, 200) : null, b.error ? String(b.error).slice(0, 2000) : null, id);
      logAccess('board', card.worker || '', reqIp(req), 'result', `card ${id} ${card.status}`);
      broadcast('board', q.listCards.all());
      return json(res, 200, card);
    }
    // inline follow-up: add another prompt to a settled card → re-queue (kept session_id → --resume)
    if (p.startsWith('/api/board/') && p.endsWith('/followup') && req.method === 'POST') {
      const b = await body(req);
      if (b.__oversized) { res.writeHead(413, { 'content-type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', connection: 'close' }); return res.end(JSON.stringify({ error: 'body too large' })); }
      const prompt = String(b.prompt || '').trim();
      if (!prompt) return json(res, 400, { error: 'prompt required' });
      const card = q.followupCard.get(prompt, Number(p.split('/')[3]));
      if (!card) return json(res, 404, { error: 'unknown card' });
      broadcast('board', q.listCards.all());
      return json(res, 200, card);
    }
    if (p.startsWith('/api/board/') && p.endsWith('/retry') && req.method === 'POST') {
      const card = q.retryCard.get(Number(p.split('/')[3]));
      if (!card) return json(res, 404, { error: 'unknown card' });
      broadcast('board', q.listCards.all());
      return json(res, 200, card);
    }
    // rename / reorder only — the prompt itself is immutable once submitted (locked until Claude replies)
    if (p.startsWith('/api/board/') && req.method === 'PATCH') {
      const cur = q.getCard.get(Number(p.split('/')[3]));
      if (!cur) return json(res, 404, { error: 'unknown card' });
      const b = await body(req);
      if (b.__oversized) { res.writeHead(413, { 'content-type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', connection: 'close' }); return res.end(JSON.stringify({ error: 'body too large' })); }
      const card = q.patchCard.get(b.title !== undefined ? String(b.title).slice(0, 200) : cur.title,
        b.position !== undefined ? Number(b.position) || 0 : cur.position, cur.id);
      broadcast('board', q.listCards.all());
      return json(res, 200, card);
    }
    if (p.startsWith('/api/board/') && req.method === 'DELETE') {
      const dead = q.delCard.get(Number(p.split('/').pop()));
      if (!dead) return json(res, 404, { error: 'unknown card' });
      broadcast('board', q.listCards.all());
      return json(res, 200, { ok: true });
    }

    // --- Anthropic Messages-protocol proxy (API-key providers only) ---
    if (p === '/v1/models' && req.method === 'GET') {
      const caps = new Map(q.capabilities.all().map((r) => [r.provider, r]));
      const data = [];
      const mainAlias = (process.env.AIGATE_PROXY_MAIN || '').trim();
      const smallAlias = (process.env.AIGATE_PROXY_SMALL || '').trim();
      // entries are a SUPERSET of the Anthropic ({type,display_name}) and OpenAI
      // ({object,created,owned_by}) model shapes — /v1/messages and /v1/chat/completions
      // clients share this one listing, and each scheme reads only its own fields.
      const modelEntry = (id, display_name) => ({ type: 'model', object: 'model', id, created: 0, owned_by: 'aigate', display_name });
      if (mainAlias) data.push(modelEntry(mainAlias, `claude-* (non-haiku) → ${mainAlias}`));
      if (smallAlias) data.push(modelEntry(smallAlias, `claude-*haiku* → ${smallAlias}`));
      for (const [provider, up] of Object.entries(PROXY_UPSTREAMS))
        if (caps.has(up.vault || provider)) data.push(modelEntry(`${provider}:<model-id>`, `${provider} (vaulted key ready)`));
      const emitted = new Set(data.map((m) => m.id));
      for (const provider of Object.keys(OAI_UPSTREAMS))
        if (caps.has(provider) && !emitted.has(`${provider}:<model-id>`)) data.push(modelEntry(`${provider}:<model-id>`, `${provider} (oai, vaulted key ready)`));
      return json(res, 200, { data, has_more: false });
    }
    if (p === '/v1/messages' && req.method === 'POST') {
      const raw = await rawJsonBody(req);
      if (raw.oversized) { res.writeHead(413, { 'content-type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', connection: 'close' }); return res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'body too large (32MB cap)' } })); }
      if (raw.aborted) return;   // client already gone — socket is closing, nothing to answer
      if (raw.badjson) return aerr(res, 400, 'invalid_request_error', 'invalid JSON body');
      const reqBody = raw.body;
      if (!reqBody || typeof reqBody !== 'object' || Array.isArray(reqBody)) return aerr(res, 400, 'invalid_request_error', 'body must be a JSON object');
      const model = reqBody.model;
      if (model === undefined || model === null) return aerr(res, 400, 'invalid_request_error', 'model is required');
      if (typeof model !== 'string' || !model.trim()) return aerr(res, 400, 'invalid_request_error', 'model must be a non-empty string');
      const route = resolveRoute(model);
      if (!route) return aerr(res, 404, 'not_found_error', `model not found: ${model}`);
      const upstream = PROXY_UPSTREAMS[route.provider];
      const anthropicVersion = req.headers['anthropic-version'] || '2023-06-01';
      const anthropicBeta = req.headers['anthropic-beta'];
      // dashscope's pydantic gate only accepts role 'user'|'assistant' in messages[];
      // rewrite claude's injected system messages in place so position is preserved.
      const outBody = (upstream.systemToUser && Array.isArray(reqBody.messages))
        ? { ...reqBody, messages: reqBody.messages.map((m) => (m && m.role === 'system' ? { ...m, role: 'user' } : m)) }
        : reqBody;
      const forwardBody = JSON.stringify({ ...outBody, model: route.model });
      const ip = reqIp(req);
      const label = `${model}→${route.model}`;

      const controller = new AbortController();
      const onClose = () => controller.abort();
      req.on('close', onClose);
      let upstreamRes = null, networkFault = null;
      try {
        for (const row of q.rankedKeys.all(upstream.vault || route.provider)) {
          let key;
          try { key = decrypt(row.key_enc); }
          catch { logAccess(route.provider, '', ip, 'proxy', 'decrypt-fail'); continue; }
          // THE compliance invariant: a Claude Code setup-token must never serve a proxied
          // request — vault it as an account instead. Refuse the key, keep walking the list.
          if (route.provider === 'anthropic' && key.startsWith('sk-ant-oat')) {
            logAccess(route.provider, '', ip, 'proxy', 'oauth-token-refused'); continue;
          }
          const headers = { 'content-type': 'application/json', 'anthropic-version': anthropicVersion };
          if (anthropicBeta) headers['anthropic-beta'] = anthropicBeta;
          if (upstream.auth === 'bearer') headers.authorization = 'Bearer ' + key; else headers['x-api-key'] = key;
          let r;
          try {
            r = await fetch(upstream.base() + '/v1/messages', { method: 'POST', headers, body: forwardBody, redirect: 'error', signal: controller.signal });
          } catch (e) {
            if (controller.signal.aborted) return;   // client left mid-flight — nothing to answer
            networkFault = e; break;                 // a network-level failure isn't a key problem — don't fail over
          }
          if (r.status === 401 || r.status === 403) {
            // mirror the keypoll idiom (line ~1164): flip status + alert, no extra audit row —
            // the request's one summary row (below) already carries the final outcome.
            q.setKeyStatus.run('dead', row.id);
            console.warn('[proxy] E_KEY_DEAD', route.provider, 'id', row.id, 'status', r.status);
            alert(`aigate: provider key went dead — ${route.provider}`, { provider: route.provider, id: row.id, status: r.status });
            r.body?.cancel().catch(() => {});
            continue;   // try the next usable key once through the list
          }
          upstreamRes = r; break;
        }
      } finally { req.off('close', onClose); }

      if (networkFault) {
        logAccess(route.provider, '', ip, 'proxy', `${label} network-error`);
        return aerr(res, 502, 'api_error', 'upstream request failed: ' + String((networkFault && networkFault.message) || networkFault));
      }
      if (!upstreamRes) {
        logAccess(route.provider, '', ip, 'proxy', `${label} 529`);
        return aerr(res, 529, 'overloaded_error', `no working key for ${route.provider}`);
      }
      logAccess(route.provider, '', ip, 'proxy', `${label} ${upstreamRes.status}`);
      const respHeaders = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
      for (const h of ['content-type', 'retry-after', 'request-id']) {
        const v = upstreamRes.headers.get(h);
        if (v) respHeaders[h] = v;
      }
      for (const [k, v] of upstreamRes.headers.entries()) if (k.startsWith('anthropic-')) respHeaders[k] = v;
      res.writeHead(upstreamRes.status, respHeaders);
      if (!upstreamRes.body) return res.end();
      // pipeline, not a hand-rolled write/drain loop: a client that vanishes mid-stream
      // destroys res → pipeline destroys the upstream reader too (billing stops). The
      // loop version had two daemon-level faults: write-after-destroy emits an unhandled
      // res 'error' (→ uncaughtException → the whole vault restarts), and a drain promise
      // on a destroyed res never resolves, pinning the upstream connection forever.
      try { await pipeline(Readable.fromWeb(upstreamRes.body), res); }
      catch { if (!res.destroyed) res.destroy(); }
      return;
    }

    // --- OpenAI-scheme proxy (codex → /responses; opencode et al → /chat/completions) ---
    // Mirror of the /v1/messages handler on the OpenAI wire: same ranked-key failover,
    // dead-key flip, audit row, abort propagation and SSE pipeline — OpenAI envelopes.
    // One body serves both suffixes; a provider without a Responses endpoint just has
    // its upstream 404 pass through, which is the honest signal for codex to show.
    const oaiProxy = async (upstreamPath) => {
      const raw = await rawJsonBody(req);
      if (raw.oversized) { res.writeHead(413, { 'content-type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', connection: 'close' }); return res.end(JSON.stringify({ error: { message: 'body too large (32MB cap)', type: 'invalid_request_error', code: '413' } })); }
      if (raw.aborted) return;
      if (raw.badjson) return oerr(res, 400, 'invalid JSON body');
      const reqBody = raw.body;
      if (!reqBody || typeof reqBody !== 'object' || Array.isArray(reqBody)) return oerr(res, 400, 'body must be a JSON object');
      const model = reqBody.model;
      if (model === undefined || model === null) return oerr(res, 400, 'model is required');
      if (typeof model !== 'string' || !model.trim()) return oerr(res, 400, 'model must be a non-empty string');
      const route = resolveOaiRoute(model);
      if (!route) return oerr(res, 404, `model not found: ${model}`, 'not_found_error');
      const upstream = OAI_UPSTREAMS[route.provider];
      const forwardBody = JSON.stringify({ ...reqBody, model: route.model });
      const ip = reqIp(req);
      const label = `${model}→${route.model}`;

      const controller = new AbortController();
      const onClose = () => controller.abort();
      req.on('close', onClose);
      let upstreamRes = null, networkFault = null;
      try {
        for (const row of q.rankedKeys.all(route.provider)) {
          let key;
          try { key = decrypt(row.key_enc); }
          catch { logAccess(route.provider, '', ip, 'proxy', 'decrypt-fail'); continue; }
          let r;
          try {
            r = await fetch(upstream.base() + upstreamPath, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key }, body: forwardBody, redirect: 'error', signal: controller.signal });
          } catch (e) {
            if (controller.signal.aborted) return;
            networkFault = e; break;   // network-level failure isn't a key problem
          }
          if (r.status === 401 || r.status === 403) {
            q.setKeyStatus.run('dead', row.id);
            console.warn('[oai-proxy] E_KEY_DEAD', route.provider, 'id', row.id, 'status', r.status);
            alert(`aigate: provider key went dead — ${route.provider}`, { provider: route.provider, id: row.id, status: r.status });
            r.body?.cancel().catch(() => {});
            continue;
          }
          upstreamRes = r; break;
        }
      } finally { req.off('close', onClose); }

      if (networkFault) {
        logAccess(route.provider, '', ip, 'proxy', `${label} network-error`);
        return oerr(res, 502, 'upstream request failed: ' + String((networkFault && networkFault.message) || networkFault), 'api_error');
      }
      if (!upstreamRes) {
        logAccess(route.provider, '', ip, 'proxy', `${label} 529`);
        return oerr(res, 529, `no working key for ${route.provider}`, 'overloaded_error');
      }
      logAccess(route.provider, '', ip, 'proxy', `${label} ${upstreamRes.status}`);
      const respHeaders = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
      for (const h of ['content-type', 'retry-after', 'request-id']) {
        const v = upstreamRes.headers.get(h);
        if (v) respHeaders[h] = v;
      }
      res.writeHead(upstreamRes.status, respHeaders);
      if (!upstreamRes.body) return res.end();
      try { await pipeline(Readable.fromWeb(upstreamRes.body), res); }
      catch { if (!res.destroyed) res.destroy(); }
      return;
    };
    if (p === '/v1/chat/completions' && req.method === 'POST') return oaiProxy('/chat/completions');
    if (p === '/v1/responses' && req.method === 'POST') return oaiProxy('/responses');

    if (p === '/api/spend' || p.startsWith('/api/spend/')) return handleSpend(req, res, url, { db, reqIp, json, body, shortHost, logAccess });
    return json(res, 404, { error: 'not found' });
  } catch (e) {
    // malformed %-encoding in a path segment throws URIError from decodeURIComponent —
    // that's a client mistake (400), not our fault (500).
    if (e instanceof URIError) return json(res, 400, { error: 'bad url encoding' });
    // keep the raw fault server-side; a bearer holder isn't necessarily the operator,
    // and SQLite/fs error strings leak paths + internals.
    console.error('[500]', req.method, p, String((e && e.message) || e));
    return json(res, 500, { error: 'internal error' });
  }
});

// ws upgrade (token-gated; bearer rides the 'bearer.<token>' subprotocol so it never lands in URL access logs)
server.on('upgrade', (req, socket, head) => {
  // same '//' trap as the request handler, but this listener is SYNC — an unguarded
  // throw here is uncaughtException → shutdown(1) → autoheal crash-loop, pre-auth
  let path; try { path = new URL(req.url, 'http://x').pathname; } catch { socket.destroy(); return; }
  const wsAddr = reqIp(req);
  if (!firewall.allows(wsAddr)) { console.warn('[net] denied', wsAddr, 'UPGRADE', path); socket.destroy(); return; }
  if (path !== '/ws') { void transparentProxy.unsupported(req, socket, head); return; }
  // bearer rides the subprotocol (machine clients); a browser on the master password
  // has no token in-page, so also accept its signed session cookie (same as authed()).
  const wsAuthed = String(req.headers['sec-websocket-protocol'] || '').split(',')
    .some((p) => p.trim().startsWith('bearer.') && tokenMatches(p.trim().slice(7), TOKEN))
    || (!!DASH_PW && verifySession(SESS_SECRET, parseCookie(req.headers.cookie, SESS_COOKIE)));
  // same per-IP brute-force throttle as the HTTP path: a locked IP is refused even with a
  // valid token, a bad bearer/cookie on /ws counts as a fail, a good one clears the count.
  if (authLocked(wsAddr)) { console.warn('[ws] locked', wsAddr); socket.destroy(); return; }
  if (path === '/ws' && !wsAuthed) authFail(wsAddr);
  if (!wsAuthed) { console.warn('[ws] denied', wsAddr); socket.destroy(); return; }
  authOk(wsAddr);
  wss.handleUpgrade(req, socket, head, (ws) => {
    // a mid-send ECONNRESET (sleeping laptop tab) otherwise emits an unlistened
    // 'error' → uncaughtException → the whole vault daemon restarts
    ws.isAlive = true;
    ws.firewallClientIp = wsAddr;
    ws.on('error', () => ws.terminate());
    ws.on('pong', () => { ws.isAlive = true; });
    ws.send(JSON.stringify({ type: 'accounts', data: q.listAccounts.all(), ts: new Date().toISOString() }));
  });
});

server.on('checkContinue', (req, res) => {
  req.aigateExpectContinue = true;
  server.emit('request', req, res);
});
server.on('connect', (req, socket, head) => {
  if (!firewall.allows(reqIp(req))) { console.warn('[net] denied', reqIp(req), 'CONNECT'); socket.destroy(); return; }
  void transparentProxy.unsupported(req, socket, head);
});

// ---- usage poller ------------------------------------------------------
// Read each account's REAL rate-limit headroom straight from Anthropic and
// update the vault. No proxy: this is aigate polling on its own tokens so
// selection/skip stays accurate and auto-recovers after a reset window.
const allTokensStmt = db.prepare(`SELECT account, token_enc, kind, disabled, reauth_needed FROM accounts WHERE token_enc IS NOT NULL`);
// ---- Claude full login: aigate is the sole refresh owner -------------------
const claudeOauthInflight = new Map();
const getClaudeOauth = db.prepare(`SELECT * FROM accounts WHERE account=?`);
const putClaudeOauth = db.prepare(`UPDATE accounts SET oauth_enc=?,oauth_expires_at=?,oauth_refreshed_at=?,oauth_reauth_needed=0,oauth_refresh_unknown=0,oauth_retry_at=0 WHERE account=? AND kind='claude'`);
function saveClaudeOauth(account, auth, durable = true) {
  const write = () => putClaudeOauth.run(encrypt(JSON.stringify(auth)), auth.expiresAt, Date.now(), account);
  return durable ? durably(write) : write();
}
function claudeOauthReason(row) {
  if (!row || row.kind !== 'claude' || !row.oauth_enc) return 'not_present';
  if (row.oauth_reauth_needed) return 'needs_reauth';
  if (row.oauth_refresh_unknown) return 'refresh_unknown';
  return null;
}
function flagClaudeOauth(account, flag, reason) {
  // Both identifiers are internal constants, never request input. Reasons are fixed strings;
  // upstream errors and exception messages may contain credentials and must not be logged.
  durably(() => db.prepare(`UPDATE accounts SET ${flag}=1${flag === 'oauth_reauth_needed' ? ',oauth_refresh_unknown=0' : ''} WHERE account=?`).run(account));
  logAccess(account, '', '', 'claude-oauth-refresh', reason);
  broadcast('accounts', q.listAccounts.all());
  return { full_unavailable: reason };
}
function refreshClaudeOauth(account) {
  let pending = claudeOauthInflight.get(account);
  if (!pending) {
    pending = doRefreshClaudeOauth(account).catch(() => ({ full_unavailable: 'refresh_unknown' })).finally(() => claudeOauthInflight.delete(account));
    claudeOauthInflight.set(account, pending);
  }
  return pending;
}
async function doRefreshClaudeOauth(account) {
  const row = getClaudeOauth.get(account);
  const reason = claudeOauthReason(row);
  if (reason) return { full_unavailable: reason };
  let auth;
  try { auth = JSON.parse(decrypt(row.oauth_enc)); }
  catch { return flagClaudeOauth(account, 'oauth_reauth_needed', 'decrypt_failed'); }
  if (auth.refreshTokenExpiresAt != null && auth.refreshTokenExpiresAt <= Date.now())
    return flagClaudeOauth(account, 'oauth_reauth_needed', 'needs_reauth');
  if (Date.now() < row.oauth_retry_at || Date.now() - row.oauth_attempted_at < 600000)
    return { full_unavailable: 'refresh_backoff' };
  if (!claudeOauthDue(row)) return {};
  // The ciphertext comparison arbitrates ownership across processes and reimports.
  const claimed = durably(() => db.prepare(`UPDATE accounts SET oauth_refresh_unknown=1,oauth_attempted_at=?
    WHERE account=? AND oauth_refresh_unknown=0 AND oauth_enc=?`).run(Date.now(), account, row.oauth_enc));
  if (claimed.changes !== 1) return { full_unavailable: 'refresh_inflight' };
  let response, text;
  try {
    response = await fetch(CLAUDE_OAUTH.tokenUrl(), {
      method: 'POST', redirect: 'error',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      // Claude Code 2.1.330, Xle(): JSON, scope joined by spaces, optional expires_in
      // only when explicitly requested by its caller. No profile or inference request.
      body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: auth.refreshToken,
        client_id: CLAUDE_OAUTH.clientId(), scope: (auth.scopes.length ? auth.scopes : ['user:profile', 'user:inference', 'user:sessions:claude_code', 'user:mcp_servers', 'user:file_upload', 'user:plugins']).join(' ') }),
      signal: AbortSignal.timeout(CLAUDE_OAUTH.timeoutMs()),
    });
    text = await response.text();
  } catch (error) {
    if (codexPreSend(error)) {
      durably(() => db.prepare('UPDATE accounts SET oauth_refresh_unknown=0 WHERE account=?').run(account));
      return { full_unavailable: 'refresh_unreachable' };
    }
    return flagClaudeOauth(account, 'oauth_refresh_unknown', 'refresh_unknown');
  }
  let data;
  try { data = JSON.parse(text); } catch { /* ambiguous response: halt below */ }
  if ((response.status === 400 || response.status === 401) && data?.error === 'invalid_grant') {
    return flagClaudeOauth(account, 'oauth_reauth_needed', 'needs_reauth');
  }
  if (response.status === 429 || (response.status === 400 && ['invalid_request', 'invalid_scope'].includes(data?.error))) {
    const header = response.headers.get('retry-after');
    const numeric = header != null && /^\d+(?:\.\d+)?$/.test(header.trim());
    const requestedDelay = numeric ? Number(header) * 1000 : Date.parse(header) - Date.now();
    const delay = Math.min(3600000, Math.max(0, Number.isFinite(requestedDelay) ? requestedDelay : 300000));
    durably(() => db.prepare('UPDATE accounts SET oauth_refresh_unknown=0,oauth_retry_at=? WHERE account=?').run(Date.now() + delay, account));
    return { full_unavailable: 'refresh_backoff' };
  }
  if (!response.ok || !data || typeof data.access_token !== 'string' || !data.access_token.trim()
      || typeof data.expires_in !== 'number' || !Number.isFinite(data.expires_in) || data.expires_in <= 0
      || (data.refresh_token !== undefined && (typeof data.refresh_token !== 'string' || !data.refresh_token.trim()))
      || (data.scope !== undefined && typeof data.scope !== 'string')
      || (data.refresh_token_expires_in !== undefined && (typeof data.refresh_token_expires_in !== 'number' || !Number.isFinite(data.refresh_token_expires_in) || data.refresh_token_expires_in <= 0)))
    return flagClaudeOauth(account, 'oauth_refresh_unknown', 'refresh_unknown');
  const next = { ...auth, accessToken: data.access_token, refreshToken: data.refresh_token ?? auth.refreshToken,
    expiresAt: Date.now() + data.expires_in * 1000,
    scopes: data.scope === undefined ? auth.scopes : data.scope.split(' ').filter(Boolean) };
  if (data.refresh_token_expires_in !== undefined) next.refreshTokenExpiresAt = Date.now() + data.refresh_token_expires_in * 1000;
  // Retain the rotated pair in this single-flight task through transient disk failures.
  for (let attempt = 0; ; attempt++) {
    try {
      if (saveClaudeOauth(account, next).changes !== 1) throw new Error('row vanished');
      break;
    } catch {
      if (attempt === 3) return { full_unavailable: 'refresh_unknown' }; // pending is already durable
      await new Promise((resolve) => setTimeout(resolve, 100 * 2 ** attempt));
    }
  }
  logAccess(account, '', '', 'claude-oauth-refresh', 'ok');
  broadcast('accounts', q.listAccounts.all());
  return {};
}
function claudeOauthDue(row) {
  // Anthropic revokes the previous access token on refresh, killing every running
  // claude session still holding it. Refresh as late as is safe (1 h before expiry)
  // rather than at half-life; a freshly handed-out token still gets at least an hour.
  const lifetime = Math.max(0, row.oauth_expires_at - row.oauth_refreshed_at);
  const lead = Math.min(CLAUDE_OAUTH.refreshAheadMs(), lifetime / 2);
  return row.oauth_expires_at - Date.now() < lead || Date.now() - row.oauth_refreshed_at >= 86400000;
}
async function claudeOauthFresh(account) {
  let row = getClaudeOauth.get(account);
  const pending = claudeOauthInflight.get(account);
  const reason = claudeOauthReason(row);
  if (reason && !pending) return { full_unavailable: reason };
  if (pending || claudeOauthDue(row)) {
    const task = pending || refreshClaudeOauth(account);
    let timer;
    let result;
    try {
      result = await Promise.race([task, new Promise((resolve) => { timer = setTimeout(() => resolve(null), 10000); })]);
    } finally { clearTimeout(timer); }
    if (result === null) {
      // Only the local owner may serve its still-valid pre-refresh token.
      if (row.oauth_expires_at <= Date.now()) return { full_unavailable: 'refresh_inflight' };
    } else {
      if (result.full_unavailable && !(result.full_unavailable === 'refresh_backoff' && row.oauth_expires_at > Date.now())) return result;
      row = getClaudeOauth.get(account);
      const reason = claudeOauthReason(row);
      if (reason) return { full_unavailable: reason };
    }
  }
  if (row.oauth_expires_at <= Date.now()) return { full_unavailable: 'access_expired' };
  let auth;
  try { auth = JSON.parse(decrypt(row.oauth_enc)); }
  catch { return { full_unavailable: 'decrypt_failed' }; }
  return { oauth_access_token: auth.accessToken, oauth_expires_at: auth.expiresAt, oauth_scopes: auth.scopes };
}
async function tickClaudeOauth() {
  const rows = db.prepare(`SELECT * FROM accounts WHERE kind='claude' AND oauth_enc IS NOT NULL
    AND oauth_reauth_needed=0 AND oauth_refresh_unknown=0`).all();
  await Promise.all(rows.filter(claudeOauthDue).map((row) => refreshClaudeOauth(row.account)));
}

// ---- codex (ChatGPT) accounts: owned refresh + usage poll ----------------
// aigate owns the OAuth refresh for Codex rows (clients receive a fresh auth.json). Refresh
// tokens ROTATE with reuse detection, so exactly ONE caller may spend a given refresh token:
// a per-account in-flight promise makes concurrent callers share one token call.
const codexInflight = new Map();   // account -> Promise<result>
// permanent = the refresh token is spent/revoked/expired and no retry will help.
const CODEX_DEAD_RX = /invalid_grant|refresh_token_reused|refresh_token_expired|refresh_token_invalidated|already (?:been )?used|expired|revoked/i;
// Errors that provably happened BEFORE the request reached the server: nothing was spent, so
// the same refresh token may be retried later. Anything else (response timeout, reset after
// send, 5xx, garbage 200) may have consumed the single-use token → refresh_unknown, halt.
// ENETUNREACH/EHOSTUNREACH fail at connect(2): no route, so no byte of the body left this box.
// ECONNRESET is deliberately NOT here: it can arrive after the body was written (the server read
// it, spent the token, then dropped the socket), and undici's error doesn't say which — unknown.
const CODEX_PRESEND_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'ENETUNREACH', 'EHOSTUNREACH']);
function codexPreSend(e) {
  const c = e && e.cause;
  if (!c) return false;
  if (CODEX_PRESEND_CODES.has(c.code)) return true;
  return Array.isArray(c.errors) && c.errors.length > 0 && c.errors.every((x) => CODEX_PRESEND_CODES.has(x && x.code));
}
const nowS = () => Math.floor(Date.now() / 1000);
const readCodexAuth = (row) => { try { const a = JSON.parse(decrypt(row.token_enc)); return a && a.tokens ? a : null; } catch { return null; } };

// ---- refresh ledger: survives a DB restore ---------------------------------
// ext_id -> {last_refresh, rt_hash}. Lives beside (never inside) data/backups, so a restored
// backup can't bring it back in time. Written AFTER each durable credential write; at boot a row
// that is behind it means the DB was restored and its refresh token may already be spent.
// Prod DB is data/aigate.db → data/codex-ledger.json; any other DB filename (tests, scratch
// instances) gets its own `<db>.codex-ledger.json` so instances sharing a directory never cross.
const LEDGER_PATH = process.env.AIGATE_CODEX_LEDGER
  || (basename(DB_PATH) === 'aigate.db' ? join(dirname(DB_PATH), 'codex-ledger.json') : DB_PATH + '.codex-ledger.json');
// The ledger may live outside the data/ bind mount (compose sets AIGATE_CODEX_LEDGER), so make
// sure its directory exists; best effort — a failure surfaces as an alerted write failure.
try { mkdirSync(dirname(LEDGER_PATH), { recursive: true }); } catch { /* ledgerWrite reports it */ }
let ledger = {};
let ledgerWriteFailed = false;   // edge latch: one alert per outage, re-armed by the next good write
function ledgerRead() {
  try { const j = JSON.parse(readFileSync(LEDGER_PATH, 'utf8')); return j && typeof j === 'object' && !Array.isArray(j) ? j : null; }
  catch (e) { return e && e.code === 'ENOENT' ? { missing: true } : null; }
}
function ledgerWrite() {
  const tmp = `${LEDGER_PATH}.${process.pid}.tmp`;
  const fd = openSync(tmp, 'w', 0o600);
  try { writeSync(fd, JSON.stringify(ledger)); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, LEDGER_PATH);
  try { chmodSync(LEDGER_PATH, 0o600); } catch { /* best effort */ }
}
function ledgerNote(auth) {
  const t = auth && auth.tokens;
  if (!t || !t.account_id || !t.refresh_token) return;
  ledger[t.account_id] = { last_refresh: auth.last_refresh, rt_hash: rtHash(t.refresh_token) };
  try { ledgerWrite(); ledgerWriteFailed = false; }
  catch (e) {
    console.error('[ledger] write failed (credential IS durable in the DB)', String((e && e.message) || e));
    if (!ledgerWriteFailed) { ledgerWriteFailed = true; alert(`aigate: codex refresh ledger write FAILED at ${LEDGER_PATH} — restore guard is blind to new rotations until it recovers`, { ledger: LEDGER_PATH }); }
  }
}
// Run once at module load, before any poll can spend a refresh token.
function codexRestoreGuard() {
  const rows = db.prepare(`SELECT account,token_enc,ext_id FROM accounts WHERE kind='codex'`).all();
  const read = ledgerRead();
  if (!read) {
    // The file EXISTS but can't be trusted: we cannot prove the DB isn't a restored one, so every
    // codex row's refresh token is suspect. Halt them all, keep the evidence, start a fresh ledger.
    const aside = `${LEDGER_PATH}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    try { renameSync(LEDGER_PATH, aside); } catch (e) { console.error('[ledger] could not move the unreadable ledger aside', String((e && e.message) || e)); }
    console.error(`[ledger] ledger unreadable at ${LEDGER_PATH} (moved to ${aside}) — halting codex auto-refresh`);
    ledger = {};
    for (const r of rows) { const a = readCodexAuth(r); if (a) ledger[a.tokens.account_id] = { last_refresh: a.last_refresh, rt_hash: rtHash(a.tokens.refresh_token) }; }
    if (rows.length) { try { ledgerWrite(); } catch (e) { console.error('[ledger] seed write failed', String((e && e.message) || e)); } }
    const names = rows.map((r) => r.account);
    for (const n of names) { durably(() => q.setRefreshUnknown.run(1, n)); logAccess(n, '', '', 'codex-restore-guard', 'ledger unreadable'); }
    if (names.length) alert(`aigate: codex refresh ledger unreadable — auto-refresh halted for ${names.length} account${names.length === 1 ? '' : 's'} (${names.join(', ')}). Push fresh tokens with \`ai codex adopt\` or POST /api/accounts/:name/refresh?force=1 after verifying`, { accounts: names });
    return names;
  }
  if (read.missing) {
    console.error(`[ledger] no ledger yet at ${LEDGER_PATH} — restore guard skipped, seeding from the DB`);
    ledger = {};
    for (const r of rows) { const a = readCodexAuth(r); if (a) ledger[a.tokens.account_id] = { last_refresh: a.last_refresh, rt_hash: rtHash(a.tokens.refresh_token) }; }
    if (rows.length) { try { ledgerWrite(); } catch (e) { console.error('[ledger] seed write failed', String((e && e.message) || e)); } }
    return [];
  }
  ledger = read;
  const halted = []; let dirty = false;
  for (const r of rows) {
    const a = readCodexAuth(r); if (!a) continue;
    const ext = r.ext_id || a.tokens.account_id;
    const v = ledgerVerdict(ledger[ext], a);
    if (v === 'stale') {
      durably(() => q.setRefreshUnknown.run(1, r.account));
      logAccess(r.account, '', '', 'codex-restore-guard', 'DB behind the refresh ledger — auto-refresh halted');
      halted.push(r.account);
    } else if (v === 'unknown' || v === 'ahead') { ledger[ext] = { last_refresh: a.last_refresh, rt_hash: rtHash(a.tokens.refresh_token) }; dirty = true; }
  }
  if (dirty) { try { ledgerWrite(); } catch { /* next credential write retries */ } }
  if (halted.length) {
    console.error('[ledger] vault restored from backup — codex auto-refresh halted for', halted.join(', '));
    alert(`aigate: vault restored from backup — codex auto-refresh halted for ${halted.length} account${halted.length === 1 ? '' : 's'} (${halted.join(', ')}). Push fresh tokens with \`ai codex adopt\` or POST /api/accounts/:name/refresh?force=1 after verifying`, { accounts: halted });
  }
  return halted;
}
codexRestoreGuard();

// edge-triggered: alert only on the 0→1 transition
function flagCodexReauth(account, auditResult, alertText) {
  const prior = q.getAcct.get(account);
  durably(() => q.setReauth.run(1, account));
  logAccess(account, '', '', 'codex-refresh', auditResult);
  if (prior && !prior.reauth_needed) alert(alertText, { account });
  broadcast('accounts', q.listAccounts.all());
}
function markRefreshUnknown(account, why) {
  const prior = q.getAcct.get(account);
  durably(() => q.setRefreshUnknown.run(1, account));
  logAccess(account, '', '', 'codex-refresh', 'unknown — auto-refresh halted');
  console.error('[codex] refresh outcome unknown for', account, '—', why);
  if (!prior || !prior.refresh_unknown) alert(`aigate: codex account ${account} refresh outcome unknown (${why}) — auto-refresh halted until a sync, re-add, or forced refresh`, { account });
  broadcast('accounts', q.listAccounts.all());
}

// staleAccess: the access token the caller just got a 401 on — if the stored one already
// differs, someone else refreshed in the meantime and re-spending the family would be waste.
function refreshCodex(account, { staleAccess } = {}) {
  let p = codexInflight.get(account);
  // a prompt run holds a copy of this login: rotating the family under it would orphan the child's copy
  if (!p && codexBusy.has(account)) return Promise.resolve({ error: 'in use by a prompt run', busy: true });
  if (!p) {
    p = doRefreshCodex(account, staleAccess).finally(() => codexInflight.delete(account));
    codexInflight.set(account, p);
  }
  return p;
}
async function doRefreshCodex(account, staleAccess) {
  const row = q.getAcct.get(account);
  if (!row || row.kind !== 'codex' || !row.token_enc) return { error: 'unknown codex account' };
  // dead refresh token / unknown outcome: spending it again can only revoke the whole family
  if (row.reauth_needed) return { error: 'reauth needed', reauth: true };
  if (row.refresh_unknown) return { error: 'refresh_unknown', unknown: true };
  const auth = readCodexAuth(row);
  if (!auth) return { error: 'decrypt' };
  if (staleAccess && auth.tokens.access_token !== staleAccess) return { ok: true, auth, exp: row.token_exp, reused: true };
  // a caller that read the row just before another caller's refresh landed: it's fresh now
  if (!staleAccess && row.token_exp != null && row.token_exp - nowS() >= CODEX.refreshAheadS()) return { ok: true, auth, exp: row.token_exp, reused: true };
  let r, text;
  try {
    r = await fetch(CODEX.tokenUrl(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      // body shape verified against openai/codex codex-rs/login (oauth/client.rs refresh() with
      // TokenEncoding::Json: grant_type + client_id + refresh_token, JSON, no scope)
      body: JSON.stringify({ client_id: CODEX.clientId(), grant_type: 'refresh_token', refresh_token: auth.tokens.refresh_token }),
      signal: AbortSignal.timeout(CODEX.tokenTimeoutMs()),
      redirect: 'error',   // a live refresh token rides this body — never follow a 30x to another host
    });
    text = await r.text();
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (codexPreSend(e)) return { error: msg, transient: true };   // never sent: state untouched, retry later
    markRefreshUnknown(account, msg);
    return { error: msg, unknown: true };
  }
  if (!r.ok) {
    if (r.status === 401 || (r.status === 400 && CODEX_DEAD_RX.test(text))) {
      flagCodexReauth(account, 'invalid_grant', `aigate: codex account ${account} refresh token is dead — re-login needed`);
      return { error: 'invalid_grant', reauth: true };
    }
    markRefreshUnknown(account, 'token endpoint ' + r.status);
    return { error: 'token endpoint ' + r.status, unknown: true };
  }
  let j; try { j = JSON.parse(text); } catch { markRefreshUnknown(account, 'non-JSON 200'); return { error: 'token endpoint returned non-JSON', unknown: true }; }
  if (!j || typeof j.access_token !== 'string' || !j.access_token) { markRefreshUnknown(account, '200 without access_token'); return { error: 'token endpoint returned no access_token', unknown: true }; }
  const idTok = typeof j.id_token === 'string' && j.id_token ? j.id_token : auth.tokens.id_token;
  const next = { auth_mode: 'chatgpt', OPENAI_API_KEY: null,
    tokens: { id_token: idTok, access_token: j.access_token, refresh_token: (typeof j.refresh_token === 'string' && j.refresh_token) || auth.tokens.refresh_token, account_id: auth.tokens.account_id },
    last_refresh: new Date().toISOString() };
  const acc = decodeJwtPayload(j.access_token);
  const exp = acc && Number.isFinite(acc.exp) ? Math.trunc(acc.exp) : nowS() + 10 * 86400;
  const plan = ((decodeJwtPayload(idTok) || {})['https://api.openai.com/auth'] || {}).chatgpt_plan_type || null;
  // persisted synchronously (and durably) BEFORE the promise resolves: the rotated refresh token
  // exists nowhere else, and losing it to a crash between response and write would orphan the account
  let changes = 0;
  try { changes = durably(() => q.updCodexAuth.run(encrypt(JSON.stringify(next)), exp, plan, account)).changes; }
  catch (e) { markRefreshUnknown(account, 'persist failed: ' + String((e && e.message) || e)); return { error: 'persist failed', unknown: true }; }
  if (changes === 0) { markRefreshUnknown(account, 'row vanished before the rotated token could be saved'); return { error: 'persist affected 0 rows', unknown: true }; }
  ledgerNote(next);
  return { ok: true, auth: next, exp };
}
// The credential a caller may use right now: refresh only when the access token is inside
// the ahead-window; a failed EARLY refresh never withholds a token that's still valid.
async function codexFresh(account) {
  // never hand out a pre-rotation token while a refresh for this account is running
  const inflight = codexInflight.get(account);
  if (inflight) await inflight.catch(() => {});
  const row = q.getAcct.get(account);
  if (!row || row.kind !== 'codex' || !row.token_enc) return { error: 'unknown codex account' };
  const auth = readCodexAuth(row);
  if (!auth) return { decryptFail: true, error: 'decrypt' };
  if (row.token_exp == null || row.token_exp - nowS() >= CODEX.refreshAheadS()) return { auth };
  const r = await refreshCodex(account);
  if (r.ok) return { auth: r.auth };
  if (row.token_exp > nowS()) return { auth, refreshError: r.error, reauth: !!r.reauth };
  return { error: r.error, reauth: !!r.reauth };
}
async function fetchCodexUsage(auth) {
  const r = await fetch(CODEX.usageUrl(), {
    headers: { authorization: 'Bearer ' + auth.tokens.access_token, 'chatgpt-account-id': auth.tokens.account_id,
      'user-agent': CODEX.ua(), accept: 'application/json' },
    signal: AbortSignal.timeout(15000),
    redirect: 'error',   // carries a live bearer — never follow a 30x
  });
  return { status: r.status, text: await r.text() };
}
// noRefresh: disabled / reauth rows are read-only — a usage read is fine, the token endpoint is not.
async function pollCodexUsage(account, auth, { noRefresh = false } = {}) {
  try {
    // a refresh in flight is about to replace the credential the caller read — wait and re-read
    const inflight = codexInflight.get(account);
    if (inflight) { await inflight.catch(() => {}); const fresh = q.getAcct.get(account); const a2 = fresh && readCodexAuth(fresh); if (a2) auth = a2; }
    const cur = q.getAcct.get(account);
    if (!noRefresh && cur && cur.token_exp != null && cur.token_exp - nowS() < CODEX.refreshAheadS()) {
      const r = await refreshCodex(account);
      if (r.ok) auth = r.auth;
    }
    let u = await fetchCodexUsage(auth);
    if (u.status === 401) {
      if (noRefresh) return { account, status: 401, alive: false, note: 'access token rejected; refresh skipped (disabled or needs reauth)' };
      const r = await refreshCodex(account, { staleAccess: auth.tokens.access_token });
      if (r.reauth) return { account, status: 401, alive: false, note: 'refresh token dead — needs reauth' };
      if (!r.ok) return { account, error: r.error };
      auth = r.auth;
      u = await fetchCodexUsage(auth);
      if (u.status === 401) {
        flagCodexReauth(account, 'usage 401 after refresh', `aigate: codex account ${account} auth failed after refresh — re-login needed`);
        return { account, status: 401, alive: false, note: 'auth failed after refresh — needs reauth' };
      }
    }
    if (u.status !== 200) return { account, error: 'usage endpoint ' + u.status };
    let j; try { j = JSON.parse(u.text); } catch { return { account, error: 'usage endpoint returned non-JSON' }; }
    const rl = j && j.rate_limit;
    if (!rl || typeof rl !== 'object') return { account, error: 'usage endpoint returned no rate_limit' };   // drift: keep last-known-good
    // slot each window by its LENGTH, never by primary/secondary (Pro has only a weekly one in
    // primary). A slot with no window is written as 0 — COALESCE would freeze its stale value.
    const pct = { five: 0, seven: 0 }, reset = { five: null, seven: null };
    for (const w of [rl.primary_window, rl.secondary_window]) {
      if (!w || typeof w !== 'object') continue;
      const slot = codexWindowSlot(w.limit_window_seconds);
      const used = Number(w.used_percent);
      if (!Number.isFinite(used)) continue;
      const rs = w.reset_at != null && Number.isFinite(Number(w.reset_at)) ? Math.trunc(Number(w.reset_at))
        : (w.reset_after_seconds != null && Number.isFinite(Number(w.reset_after_seconds)) ? nowS() + Math.trunc(Number(w.reset_after_seconds)) : null);
      if (Math.round(used) >= pct[slot]) { pct[slot] = Math.round(used); reset[slot] = rs; }
    }
    // limit_reached → the worst window IS at its limit whatever percent it reported
    if (rl.limit_reached === true) pct[pct.five > pct.seven ? 'five' : 'seven'] = 100;
    q.updCodexUsage.run(pct.five, pct.seven, reset.five, reset.seven, typeof j.plan_type === 'string' && j.plan_type ? j.plan_type : null, account);
    const after = q.getAcct.get(account);
    return { account, five: pct.five, seven: pct.seven, status: 200, alive: !(after && after.reauth_needed) };
  } catch (e) {
    return { account, error: String((e && e.message) || e) };
  }
}
let polling = false;   // ponytail: skip-not-queue — a skipped cycle self-corrects next interval
async function pollUsage() {
  if (polling) { console.warn('[poll] previous cycle still running, skipping'); return; }
  polling = true;
  try {
    // parallel: one hung/dead token no longer makes the cycle N×15s and stalls later accounts.
    // node:sqlite is sync so the interleaved DB writes stay serialized on the event loop.
    const claudeResults = await claudePool.refreshAll();
    const codexResults = await Promise.all(allTokensStmt.all().filter(row => row.kind === 'codex').map(async (row) => {
      let tok;
      // no exit: partial failure stays partial, and a restart won't fix a key mismatch
      try { tok = decrypt(row.token_enc); }
      catch (e) { console.error('[poll] decrypt failed for', row.account, '— wrong AIGATE_ENCRYPTION_KEY or corrupt row:', String(e && e.message || e)); return { account: row.account, kind: row.kind, error: 'decrypt' }; }
      let res;
      if (row.kind === 'codex') {
        let auth; try { auth = JSON.parse(tok); } catch { return { account: row.account, error: 'decrypt' }; }
        res = await pollCodexUsage(row.account, auth, { noRefresh: !!(row.disabled || row.reauth_needed) });
      }
      console.log('[poll]', new Date().toISOString(), JSON.stringify(res));
      return { ...res, kind: row.kind };
    }));
    const results = [...claudeResults.map(result => ({ ...result, kind: 'claude' })), ...codexResults];
    // record cycle health so /health (and thus fleet autoheal/dashboard) can see poller degradation
    // claude rows only: ok/failed predate codex and fleet autoheal reads them via /health
    const cl = results.filter((r) => r && r.kind !== 'codex');
    const failed = cl.filter((r) => r.error).map((r) => ({ account: r.account, error: r.error }));
    const cx = results.filter((r) => r && r.kind === 'codex');
    lastPoll = { ts: new Date().toISOString(), ok: cl.length - failed.length, failed, codex_ok: cx.filter((r) => !r.error).length, codex_failed: cx.filter((r) => r.error).length };
    // unconditional: a 401'd token returns no rate-limit headers (five==null) but still
    // setReauth(1)'d the DB — a guarded broadcast left the dashboard showing a dying account green.
    broadcast('accounts', q.listAccounts.all());
    // edge-alert if this cycle left nothing selectable (or recovered)
    noteSelectable(q.pickRanked.all('claude', CUTOFF).length, { via: 'poll' });
  } finally { polling = false; }
}

// ---- provider-key liveness ---------------------------------------------
// Accounts self-heal (poll → reauth flag); provider keys were insert-and-forget,
// so a revoked/rotated key sat status='working' forever and got served silently
// (the 2026-08-14 incident: an anthropic key 401'd for real while its row stayed
// 'working' because anthropic has no oaiCompat /models route to probe).
// Probe = GET <base>/models with the key as Bearer for OpenAI-shaped APIs
// (oaiCompat), or a 1-token POST /v1/messages for anthropic. Providers with
// neither have no universal cheap check and are left untouched (skip), never
// wrongly flipped to dead.
async function checkProviderKey(meta, key) {
  if (!meta) return { skip: true };
  try {
    // anthropic doesn't speak the OpenAI /models shape — probe with the same
    // cheap 1-token /v1/messages call the account poller uses, but with the
    // API-key header pair (x-api-key + anthropic-version) instead of an OAuth Bearer.
    if (meta.id === 'anthropic') {
      const r = await fetch(meta.base.replace(/\/+$/, '') + '/v1/messages', {
        method: 'POST',
        headers: {
          'x-api-key': key,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ model: 'claude-haiku-4-5-20251001', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }),
        signal: AbortSignal.timeout(15000), redirect: 'error',
      });
      r.body?.cancel().catch(() => {});
      return { alive: tokenIsAlive(r.status), status: r.status };
    }
    if (!meta.oaiCompat || !meta.base) return { skip: true };
    const r = await fetch(meta.base.replace(/\/+$/, '') + '/models', {
      headers: { authorization: 'Bearer ' + key },
      signal: AbortSignal.timeout(15000), redirect: 'error',
    });
    r.body?.cancel().catch(() => {});
    return { alive: tokenIsAlive(r.status), status: r.status };
  } catch (e) { return { error: String((e && e.message) || e) }; }
}
let keyPolling = false;
async function pollProviderKeys() {
  if (keyPolling) { console.warn('[keypoll] previous cycle still running, skipping'); return; }
  keyPolling = true;
  try {
    let flipped = 0;
    await Promise.all(q.allWorkingKeys.all().map(async (row) => {
      let key; try { key = decrypt(row.key_enc); }
      catch { return; }   // poison key: the /api/keys decrypt guards handle it, don't flip on a read we can't do
      const chk = await checkProviderKey(PROVIDER_BY_ID.get(row.provider), key);
      if (chk.skip || chk.error) return;   // unknown provider / network blip → leave status as-is
      q.setKeyStatus.run(chk.alive ? 'working' : 'dead', row.id);
      if (!chk.alive) {
        flipped++;
        console.warn('[keypoll] E_KEY_DEAD', row.provider, 'id', row.id, 'status', chk.status);
        alert(`aigate: provider key went dead — ${row.provider}`, { provider: row.provider, id: row.id, status: chk.status });
      }
    }));
    if (flipped) broadcast('keys', q.listKeys.all());
  } finally { keyPolling = false; }
}

// ---- vault backup --------------------------------------------------------
// VACUUM INTO = consistent WAL-safe snapshot, zero deps. .env is deliberately
// NOT copied (no secret sprawl — backups hold ciphertext only). A failed
// backup logs loudly but never kills the daemon.
function backupNow() {
  try {
    // daily canary re-check: the boot-time canary only runs once, so a mid-life .env/key
    // swap (a bad redeploy) would silently corrupt every decrypt until the next restart.
    // Surface it loudly + alert the moment the daily cycle notices.
    try { const c = db.prepare(`SELECT v FROM meta WHERE k='canary'`).get(); if (c) decrypt(c.v); }
    catch { console.error('[canary] AIGATE_ENCRYPTION_KEY no longer decrypts this vault — a bad .env/key swap?'); alert('aigate: encryption-key canary FAILED — vault may be undecryptable'); }
    mkdirSync(BACKUP_DIR, { recursive: true, mode: 0o700 });
    // ponytail: backupNow doubles as daily maintenance — 30-day log retention, no env knob.
    // Retention runs BEFORE the snapshot so a failing backup (full disk) can't starve it.
    db.exec(`DELETE FROM request_log WHERE ts < datetime('now','-30 days')`);
    db.exec(`DELETE FROM access_log WHERE ts < datetime('now','-30 days')`);
    pruneOld(db);   // usage_events retention (AIGATE_SPEND_RETENTION_DAYS, default 400, 0 = forever)
    const cutoff = Date.now() - 14 * 86400000;
    for (const f of readdirSync(BACKUP_DIR)) {
      const m = /^aigate-(\d{4}-\d{2}-\d{2})\.db$/.exec(f);
      if (m && Date.parse(m[1]) < cutoff) unlinkSync(join(BACKUP_DIR, f));
    }
    const target = join(BACKUP_DIR, `aigate-${new Date().toISOString().slice(0, 10)}.db`);
    if (!existsSync(target)) {
      // VACUUM into a tmp then rename (atomic, same fs) — an aigate-*.db is
      // only ever a COMPLETED snapshot, never a crash/disk-full partial.
      const tmp = target + '.tmp';
      if (existsSync(tmp)) unlinkSync(tmp);
      db.exec(`VACUUM INTO '${tmp}'`);
      chmodSync(tmp, 0o600);
      renameSync(tmp, target);
    }
  } catch (e) { console.error('[backup] failed', e); alert('aigate: vault backup FAILED', { error: String((e && e.message) || e) }); }
}

// Close server + db and exit. On a fatal fault we exit non-zero so the
// supervisor (docker restart:unless-stopped / launchd KeepAlive) revives us —
// that's the self-heal. On a signal we exit 0 for a clean stop.
// In-flight prompt runs are aborted and given up to 10s to finish their cleanup: a codex child may hold a rotated
// login that only their `finally` stores back, and the DB must stay open until then.
let shuttingDown = false;
function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  void claudePool.stop();
  try { server.close(); } catch { /* not listening */ }
  const exit = () => { try { db.close(); } catch { /* already closed */ } process.exit(code); };
  if (promptRuns.size === 0) return exit();
  const runs = [...promptRuns];
  for (const r of runs) r.abort();
  Promise.race([Promise.allSettled(runs.map((r) => r.done)), new Promise((r) => setTimeout(r, 10000))]).then(exit);
}

// Only auto-start (listen + poll + supervise) when run directly. When imported
// (tests) the caller drives server.listen() and none of this installs.
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  // don't let a stray async throw silently kill the daemon
  process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));
  process.on('uncaughtException', (e) => { console.error('[uncaughtException]', e); shutdown(1); });
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { console.log(`[${sig}] shutting down`); shutdown(0); });

  // finished BEFORE the pollers start: a codex refresh must not spend a token a crashed run already rotated
  if (promptApiOn()) {
    try { const r = await promptBootSweep(); if (r.removed) console.log('[prompt] boot sweep:', JSON.stringify(r)); }
    catch (e) { console.error('[prompt] boot sweep failed', String((e && e.message) || e)); }
    promptSelfCheck();
  }

  // internal watchdog: WRITE-ping, not SELECT — in WAL mode readers never block
  // on a wedged writer (disk full, ro-remount, stuck write lock), so a read
  // ping stays green while every POST 500s. A failed write exits so the
  // supervisor restarts a fresh process. ponytail: db-ping only — widen the
  // check if other subsystems can hang.
  if (WATCHDOG_MS > 0) setInterval(() => {
    try { db.prepare(`INSERT INTO meta(k,v) VALUES('watchdog',datetime('now')) ON CONFLICT(k) DO UPDATE SET v=excluded.v`).run(); }
    catch (e) { console.error('[watchdog] db write failed — exiting for restart', e); shutdown(1); }
  }, WATCHDOG_MS).unref();

  // WS heartbeat: a socket that missed a pong since the last sweep is dead
  // (sleeping laptop tab) — terminate it instead of letting it rot in wss.clients
  setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false; ws.ping();
    }
  }, 30000).unref();

  // poller cycles are wrapped so a rejected cycle logs instead of crashing
  const poll = () => pollUsage().catch((e) => console.error('[poll] cycle failed', e));
  if (POLL_MS > 0) claudePool.start({ refresh: poll });

  // Independent of quota polling, disabled/parked accounts and selection traffic.
  const oauthTick = () => tickClaudeOauth().catch(() => console.error('[claude-oauth] maintenance failed'));
  void oauthTick();
  setInterval(oauthTick, 60000).unref();

  // provider-key liveness runs on its own (slower) cadence — keys change far less
  // often than account headroom. Offset from the account poll so they don't burst together.
  const keyPoll = () => pollProviderKeys().catch((e) => console.error('[keypoll] cycle failed', e));
  if (KEY_POLL_MS > 0) { setTimeout(keyPoll, 25000); setInterval(keyPoll, KEY_POLL_MS); }

  // daily vault backup (~20s after boot, then every 24h)
  setTimeout(backupNow, 20000).unref();
  setInterval(backupNow, 86400000).unref();

  // evict expired auth-throttle entries so a spray of one-shot IPs can't grow the map
  setInterval(sweepAuthFails, AUTH_WINDOW_MS).unref();
  // evict stale workers (>5min without heartbeat) so the map can't grow unbounded
  setInterval(sweepWorkers, 60000).unref(); // periodic worker sweep

  server.listen(PORT, HOST, () =>
    console.log(`aigate on http://${HOST}:${PORT}  (db ${DB_PATH})`));
}

const setShuttingDown = (v) => { shuttingDown = v; };   // test hook: shutdown() itself exits the process
export { setShuttingDown };
export { tickClaudeOauth, promptBootSweep, codexInflight, storeRotated, promptStats, server, db, pollUsage, pollProviderKeys, backupNow, openDb, isWeakToken, authFail, authLocked, authOk, shortHost, claudePool, transparentProxy };
