// Per-model weekly bucket support (Claude Fable) via anthropic-ratelimit-unified-usage-scopes.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync, mkdtempSync } from 'node:fs';
import { parseClaudeUsageScopes, classifyClaudeExhaustion } from '../src/claude-quota.js';

const FABLE_SCOPE = '264d05e766ec';
const nowS = () => Math.floor(Date.now() / 1000);
const futureS = () => nowS() + 3600;
const pastS = () => nowS() - 1;

const fable429ResetS = futureS();
const fable429Headers = [
  'anthropic-ratelimit-unified-status', 'rejected',
  'anthropic-ratelimit-unified-representative-claim', 'seven_day_overage_included',
  'anthropic-ratelimit-unified-reset', String(fable429ResetS),
  'anthropic-ratelimit-unified-7d-utilization', '0.77',
  'anthropic-ratelimit-unified-7d-status', 'allowed_warning',
  'anthropic-ratelimit-unified-7d_oi-utilization', '1.0',
  'anthropic-ratelimit-unified-7d_oi-status', 'rejected',
  'anthropic-ratelimit-unified-usage-scopes', JSON.stringify({ claimed: { usage_scope: FABLE_SCOPE, utilization: 1.0, resets_at: fable429ResetS, at_limit: true }, others: {} }),
];

const haiku200ResetS = futureS();
const haiku200Headers = [
  'anthropic-ratelimit-unified-status', 'allowed_warning',
  'anthropic-ratelimit-unified-representative-claim', 'seven_day',
  'anthropic-ratelimit-unified-7d-utilization', '0.77',
  'anthropic-ratelimit-unified-usage-scopes', JSON.stringify({ others: { [FABLE_SCOPE]: { utilization: 1.0, resets_at: haiku200ResetS, at_limit: true } } }),
];

const healthyFableResetS = futureS();
const healthyFableHeaders = [
  'anthropic-ratelimit-unified-status', 'allowed_warning',
  'anthropic-ratelimit-unified-representative-claim', 'seven_day',
  'anthropic-ratelimit-unified-7d-utilization', '0.0',
  'anthropic-ratelimit-unified-usage-scopes', JSON.stringify({ claimed: { usage_scope: FABLE_SCOPE, utilization: 0.0, resets_at: healthyFableResetS, at_limit: false }, others: {} }),
];

// ---- unit tests (no server needed) ----

test('parseClaudeUsageScopes returns the worst scope from real header sets', () => {
  const f = parseClaudeUsageScopes(fable429Headers);
  assert.equal(f.used_pct, 100);
  assert.equal(f.at_limit, true);
  assert.equal(f.reset_ms, fable429ResetS * 1000);

  const h = parseClaudeUsageScopes(haiku200Headers);
  assert.equal(h.used_pct, 100);
  assert.equal(h.at_limit, true);
  assert.equal(h.reset_ms, haiku200ResetS * 1000);

  const ok = parseClaudeUsageScopes(healthyFableHeaders);
  assert.equal(ok.used_pct, 0);
  assert.equal(ok.at_limit, false);
  assert.equal(ok.reset_ms, healthyFableResetS * 1000);
});

test('parseClaudeUsageScopes returns null for absent or malformed headers and never throws', () => {
  assert.equal(parseClaudeUsageScopes([]), null);
  assert.equal(parseClaudeUsageScopes({ 'anthropic-ratelimit-unified-usage-scopes': 'not json' }), null);
  assert.equal(parseClaudeUsageScopes({ 'anthropic-ratelimit-unified-usage-scopes': '{}' }), null);
  assert.equal(parseClaudeUsageScopes({ 'anthropic-ratelimit-unified-usage-scopes': '{"claimed": 1}' }), null);
});

test('parseClaudeUsageScopes prioritizes any at_limit scope over highest utilization', () => {
  const T1 = futureS(), T2 = futureS() + 3600;
  const headers = [
    'anthropic-ratelimit-unified-usage-scopes',
    JSON.stringify({ others: { a: { utilization: 0.99, at_limit: false, resets_at: T1 }, b: { utilization: 0.90, at_limit: true, resets_at: T2 } } }),
  ];
  const parsed = parseClaudeUsageScopes(headers);
  assert.equal(parsed.used_pct, 100);
  assert.equal(parsed.at_limit, true);
  assert.equal(parsed.reset_ms, T2 * 1000);
});

test('classifyClaudeExhaustion treats seven_day_overage_included as a fable-family exhaustion', () => {
  const model = 'claude-fable-5-2-20261201';
  const ex = classifyClaudeExhaustion(429, fable429Headers, { model });
  assert.deepEqual(ex, { window: 'model', modelFamily: 'fable', resetAt: fable429ResetS * 1000, reason: 'model_quota_exhausted' });
});

test('classifyClaudeExhaustion rejects fable claim for a mismatched model', () => {
  assert.equal(classifyClaudeExhaustion(429, fable429Headers, { model: 'claude-haiku-5-5' }), null);
});

test('classifyClaudeExhaustion ignores expired fable claims', () => {
  const expired = fable429Headers.map((v, i) => i === 5 ? String(pastS()) : v);
  assert.equal(classifyClaudeExhaustion(429, expired, { model: 'claude-fable-5-2' }), null);
});

// ---- integration tests (full server) ----

const TOKEN = 'test-token-' + crypto.randomBytes(8).toString('hex');
const TMP = mkdtempSync(join(tmpdir(), 'aigate-scope-'));
process.env.AIGATE_TOKEN = TOKEN;
process.env.AIGATE_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.AIGATE_DB = join(TMP, 'scope.db');
process.env.AIGATE_POLL_MS = '0';
process.env.AIGATE_KEY_POLL_MS = '0';
process.env.HOST = '127.0.0.1';
delete process.env.AIGATE_HEADROOM_CUTOFF;
delete process.env.AIGATE_ALLOW_CIDR;
delete process.env.AIGATE_TRUST_PROXY;

const { server, db, claudePool } = await import('../src/server.js');
const H = { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' };
let base;
const api = (path, method = 'GET', body) => fetch(base + path, { method, headers: H, body: body === undefined ? undefined : JSON.stringify(body) });
const setUsage = (account, pct) => db.prepare("UPDATE accounts SET five_hour_pct=?,seven_day_pct=?,usage_updated=datetime('now'),disabled=0,reauth_needed=0,parked_until=NULL WHERE account=?").run(pct, pct, account);
const setModelScope = (account, pct, resetS) => db.prepare("UPDATE accounts SET model_scope_pct=?,model_scope_reset=?,usage_updated=datetime('now'),disabled=0,reauth_needed=0,parked_until=NULL WHERE account=?").run(pct, resetS, account);
const setPriority = (account, p) => db.prepare('UPDATE accounts SET priority=? WHERE account=?').run(p, account);
const resetSelectable = () => db.prepare("UPDATE accounts SET disabled=1 WHERE kind='claude'").run();
const selected = async () => { const r = await api('/api/select?host=t'); return r.status === 200 ? (await r.json()).account : null; };
const accountRow = async (account) => (await (await api('/api/accounts')).json()).find((a) => a.account === account);

before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  try { db.close(); } catch { /* closed */ }
  rmSync(TMP, { recursive: true, force: true });
});

test('pickRanked skips a higher-priority account whose model_scope is at limit and reset is future', async () => {
  assert.equal((await api('/api/accounts', 'POST', { account: 'high', setup_token: 'sk-ant-oat01-high' })).status, 200);
  assert.equal((await api('/api/accounts', 'POST', { account: 'low', setup_token: 'sk-ant-oat01-low' })).status, 200);
  setPriority('high', 10);
  setModelScope('high', 100, futureS());
  setUsage('low', 10);
  assert.equal(await selected(), 'low');

  // once the reset passes the account is eligible again and priority wins
  setModelScope('high', 100, pastS());
  assert.equal(await selected(), 'high');
});

test('/api/select echoes model_scope_pct and model_scope_reset', async () => {
  resetSelectable();
  assert.equal((await api('/api/accounts', 'POST', { account: 'echo', setup_token: 'sk-ant-oat01-echo' })).status, 200);
  setModelScope('echo', 77, futureS());
  const r = await api('/api/select?host=t');
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.account, 'echo');
  assert.equal(j.model_scope_pct, 77);
  assert.equal(j.model_scope_reset, futureS());
});

test('pool observeHeaders writes model_scope_pct=100 from a Haiku 200 response', async () => {
  assert.equal((await api('/api/accounts', 'POST', { account: 'probe-target', setup_token: 'sk-ant-oat01-probe' })).status, 200);
  const observed = claudePool.observeHeaders('probe-target', haiku200Headers, { status: 200 });
  assert.equal(observed.applied, true);
  const row = db.prepare('SELECT model_scope_pct, model_scope_reset FROM accounts WHERE account=?').get('probe-target');
  assert.equal(row.model_scope_pct, 100);
  assert.equal(row.model_scope_reset, haiku200ResetS);
});

test('dashboard usage reflects model-scope exhaustion', async () => {
  resetSelectable();
  assert.equal((await api('/api/accounts', 'POST', { account: 'dash', setup_token: 'sk-ant-oat01-dash' })).status, 200);
  setModelScope('dash', 100, futureS());
  const u = (await (await api('/api/usage/claude')).json()).find((a) => a.account === 'dash');
  assert.equal(u.status, 'at_limit');
  const row = await accountRow('dash');
  assert.equal(row.model_scope_pct, 100);
  assert.equal(row.model_scope_reset, futureS());
});

test('pool observeHeaders stores a 7-day fallback reset when scope is at limit with no resets_at', async () => {
  assert.equal((await api('/api/accounts', 'POST', { account: 'no-reset', setup_token: 'sk-ant-oat01-noreset' })).status, 200);
  const before = nowS();
  const headers = [
    'anthropic-ratelimit-unified-status', 'allowed_warning',
    'anthropic-ratelimit-unified-7d-utilization', '0.0',
    'anthropic-ratelimit-unified-usage-scopes', JSON.stringify({ others: { [FABLE_SCOPE]: { utilization: 1.0, at_limit: true } } }),
  ];
  const observed = claudePool.observeHeaders('no-reset', headers, { status: 200 });
  assert.equal(observed.applied, true);
  const row = db.prepare('SELECT model_scope_pct, model_scope_reset FROM accounts WHERE account=?').get('no-reset');
  assert.equal(row.model_scope_pct, 100);
  const expected = before + 7 * 24 * 60 * 60;
  assert.ok(row.model_scope_reset >= expected - 1 && row.model_scope_reset <= expected + 1, `reset ${row.model_scope_reset} should be near ${expected}`);
});

test('pool observeHeaders superseded guard preserves model_scope_pct unless at limit', async () => {
  assert.equal((await api('/api/accounts', 'POST', { account: 'guard', setup_token: 'sk-ant-oat01-guard' })).status, 200);

  const headersInit = [
    'anthropic-ratelimit-unified-status', 'allowed_warning',
    'anthropic-ratelimit-unified-7d-utilization', '0.0',
    'anthropic-ratelimit-unified-usage-scopes', JSON.stringify({ others: { [FABLE_SCOPE]: { utilization: 0.77, at_limit: false, resets_at: futureS() } } }),
  ];
  const observedInit = claudePool.observeHeaders('guard', headersInit, { status: 200 });
  assert.equal(observedInit.applied, true);
  let row = db.prepare('SELECT model_scope_pct, model_scope_reset FROM accounts WHERE account=?').get('guard');
  assert.equal(row.model_scope_pct, 77);

  // After the first observation, revision is now 1. A revision: 0 observation is superseded.
  const headersLow = [
    'anthropic-ratelimit-unified-status', 'allowed_warning',
    'anthropic-ratelimit-unified-7d-utilization', '1.0',
    'anthropic-ratelimit-unified-usage-scopes', JSON.stringify({ others: { [FABLE_SCOPE]: { utilization: 0.5, at_limit: false, resets_at: futureS() + 3600 } } }),
  ];
  const observedLow = claudePool.observeHeaders('guard', headersLow, { status: 200, revision: 0 });
  assert.equal(observedLow.applied, true);
  row = db.prepare('SELECT model_scope_pct, model_scope_reset FROM accounts WHERE account=?').get('guard');
  assert.equal(row.model_scope_pct, 77);

  const headersLimit = [
    'anthropic-ratelimit-unified-status', 'allowed_warning',
    'anthropic-ratelimit-unified-7d-utilization', '0.0',
    'anthropic-ratelimit-unified-usage-scopes', JSON.stringify({ others: { [FABLE_SCOPE]: { utilization: 1.0, at_limit: true, resets_at: futureS() + 7200 } } }),
  ];
  const observedLimit = claudePool.observeHeaders('guard', headersLimit, { status: 200, revision: 0 });
  assert.equal(observedLimit.applied, true);
  row = db.prepare('SELECT model_scope_pct, model_scope_reset FROM accounts WHERE account=?').get('guard');
  assert.equal(row.model_scope_pct, 100);
});
