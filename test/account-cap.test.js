// Per-account usage cap (cap_pct): REPLACES the global cutoff for one account, either direction.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync, mkdtempSync } from 'node:fs';

const TOKEN = 'test-token-' + crypto.randomBytes(8).toString('hex');
const TMP = mkdtempSync(join(tmpdir(), 'aigate-cap-'));
process.env.AIGATE_TOKEN = TOKEN;
process.env.AIGATE_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.AIGATE_DB = join(TMP, 'cap.db');
process.env.AIGATE_POLL_MS = '0';
process.env.AIGATE_KEY_POLL_MS = '0';
process.env.HOST = '127.0.0.1';
delete process.env.AIGATE_HEADROOM_CUTOFF;   // global cutoff = 95
delete process.env.AIGATE_ALLOW_CIDR;
delete process.env.AIGATE_TRUST_PROXY;

const { server, db } = await import('../src/server.js');
const H = { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' };
let base;
const api = (path, method = 'GET', body) => fetch(base + path, { method, headers: H, body: body === undefined ? undefined : JSON.stringify(body) });
const setUsage = (account, pct) => db.prepare("UPDATE accounts SET five_hour_pct=?,seven_day_pct=?,usage_updated=datetime('now'),disabled=0,reauth_needed=0,parked_until=NULL WHERE account=?").run(pct, pct, account);
const setCap = (account, cap) => db.prepare('UPDATE accounts SET cap_pct=? WHERE account=?').run(cap, account);
const selected = async () => { const r = await api('/api/select?host=t'); return r.status === 200 ? (await r.json()).account : null; };
const usageOf = async (account) => (await (await api('/api/usage/claude')).json()).find((a) => a.account === account);
const accountRow = async (account) => (await (await api('/api/accounts')).json()).find((a) => a.account === account);

before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await api('/api/accounts', 'POST', { account: 'capped', setup_token: 'sk-ant-oat01-capped' })).status, 200);
});
after(() => {
  server.close();
  try { db.close(); } catch { /* closed */ }
  rmSync(TMP, { recursive: true, force: true });
});

test('NULL cap behaves exactly like the global cutoff', async () => {
  setCap('capped', null);
  setUsage('capped', 94);
  assert.equal(await selected(), 'capped');
  setUsage('capped', 95);
  assert.equal(await selected(), null);
  const u = await usageOf('capped');
  assert.equal(u.status, 'at_limit');
  assert.equal(u.cap_pct, null);
  assert.equal(u.cutoff, 95);
});

test('a cap below the global cutoff skips the account at its cap', async () => {
  setCap('capped', 50);
  setUsage('capped', 49);
  assert.equal(await selected(), 'capped');
  setUsage('capped', 50);
  assert.equal(await selected(), null);        // 50 < 95 globally, but over its own cap
  const u = await usageOf('capped');
  assert.equal(u.status, 'at_limit');
  assert.equal(u.cap_pct, 50);
  assert.equal(u.cutoff, 50);
});

test('a cap above the global cutoff keeps the account selectable at 96-98% and skips it at 99%', async () => {
  setCap('capped', 99);
  for (const pct of [96, 98]) {
    setUsage('capped', pct);
    assert.equal(await selected(), 'capped', `selectable at ${pct}%`);
    assert.equal((await usageOf('capped')).status, 'ok');
  }
  setUsage('capped', 99);
  assert.equal(await selected(), null);
  assert.equal((await usageOf('capped')).status, 'at_limit');
  assert.equal((await usageOf('capped')).cutoff, 99);
});

test('health and metrics count a capped account as over cutoff (and not selectable)', async () => {
  setCap('capped', 50); setUsage('capped', 60);
  const h = await (await fetch(base + '/health')).json();
  assert.equal(h.selectable, 0);
  assert.equal(h.over_cutoff, 1);
  const m = await (await api('/api/metrics')).text();
  assert.match(m, /aigate_accounts_over_cutoff 1\b/);
  assert.match(m, /aigate_selectable 0\b/);
  setCap('capped', 99); setUsage('capped', 97);
  const h2 = await (await fetch(base + '/health')).json();
  assert.equal(h2.selectable, 1);
  assert.equal(h2.over_cutoff, 0);
});

test('PATCH cap_pct validation, clearing, rename keeps the cap, and the audit entry', async () => {
  setCap('capped', null);
  for (const bad of [0, 101, 1.5, 'abc', '60', true, -1]) {
    const r = await api('/api/accounts/capped', 'PATCH', { cap_pct: bad });
    assert.equal(r.status, 400, `cap_pct ${JSON.stringify(bad)}`);
    assert.match((await r.json()).error, /cap_pct/);
  }
  assert.equal((await accountRow('capped')).cap_pct, null);
  let r = await api('/api/accounts/capped', 'PATCH', { cap_pct: 60 });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).cap_pct, 60);
  assert.equal((await accountRow('capped')).cap_pct, 60);
  assert.ok(db.prepare("SELECT 1 FROM access_log WHERE action='account-cap' AND result='cap 60%'").get());
  // rename alongside the cap: the cap lives on the row
  r = await api('/api/accounts/capped', 'PATCH', { account: 'capped2', cap_pct: 70 });
  assert.equal(r.status, 200);
  assert.equal((await accountRow('capped2')).cap_pct, 70);
  r = await api('/api/accounts/capped2', 'PATCH', { account: 'capped' });
  assert.equal(r.status, 200);
  assert.equal((await accountRow('capped')).cap_pct, 70);   // rename alone keeps it
  r = await api('/api/accounts/capped', 'PATCH', { cap_pct: null });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).cap_pct, null);
  assert.equal((await accountRow('capped')).cap_pct, null);
  assert.ok(db.prepare("SELECT 1 FROM access_log WHERE action='account-cap' AND result='cap cleared'").get());
  assert.equal((await api('/api/accounts/capped', 'PATCH', {})).status, 400);   // still needs a field
  assert.equal((await api('/api/accounts/ghost', 'PATCH', { cap_pct: 50 })).status, 404);
});

test('POST validates cap_pct and re-adding a token preserves the existing cap', async () => {
  assert.equal((await api('/api/accounts', 'POST', { account: 'bad', setup_token: 'sk-ant-oat01-bad', cap_pct: 150 })).status, 400);
  assert.equal((await api('/api/accounts', 'POST', { account: 'fresh', setup_token: 'sk-ant-oat01-fresh', cap_pct: 40 })).status, 200);
  assert.equal((await accountRow('fresh')).cap_pct, 40);
  setCap('capped', 80);
  assert.equal((await api('/api/accounts', 'POST', { account: 'capped', setup_token: 'sk-ant-oat01-rotated' })).status, 200);
  assert.equal((await accountRow('capped')).cap_pct, 80);   // not clobbered
  assert.equal((await api('/api/accounts', 'POST', { account: 'fresh', setup_token: 'sk-ant-oat01-rotated2' })).status, 200);
  assert.equal((await accountRow('fresh')).cap_pct, 40);
  assert.equal((await api('/api/accounts', 'POST', { account: 'capped', setup_token: 'sk-ant-oat01-rotated3', cap_pct: 90 })).status, 200);
  assert.equal((await accountRow('capped')).cap_pct, 90);   // an explicit new cap wins
});

test('codex accounts take a cap too', async () => {
  const auth = { tokens: { id_token: 'a.' + Buffer.from(JSON.stringify({ email: 'c@x.io', exp: 4102444800 })).toString('base64url') + '.c', access_token: 'at', refresh_token: 'rt', account_id: 'acct-cap' } };
  const r = await api('/api/accounts', 'POST', { kind: 'codex', account: 'cx', auth_json: auth, cap_pct: 30 });
  assert.equal(r.status, 200);
  assert.equal((await accountRow('cx')).cap_pct, 30);
  assert.ok(db.prepare("SELECT 1 FROM access_log WHERE account='cx' AND action='account-cap' AND result='cap 30%'").get());
  assert.equal((await api('/api/accounts/cx', 'PATCH', { cap_pct: 55 })).status, 200);
  assert.equal((await accountRow('cx')).cap_pct, 55);
});

test('POST cap_pct:null is rejected, POST cap logs account-cap, cap-only PATCH logs no rename', async () => {
  const r = await api('/api/accounts', 'POST', { account: 'capped', setup_token: 'sk-ant-oat01-x', cap_pct: null });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /use PATCH/);
  assert.equal((await api('/api/accounts', 'POST', { account: 'logged', setup_token: 'sk-ant-oat01-l', cap_pct: 25 })).status, 200);
  assert.ok(db.prepare("SELECT 1 FROM access_log WHERE account='logged' AND action='account-cap' AND result='cap 25%'").get());
  const row = await accountRow('logged');
  const before = db.prepare("SELECT COUNT(*) n FROM access_log WHERE account='logged' AND action='account-rename'").get().n;
  assert.equal((await api('/api/accounts/logged', 'PATCH', { account: 'logged', label: row.label || '', cap_pct: 26 })).status, 200);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM access_log WHERE account='logged' AND action='account-rename'").get().n, before);
});
