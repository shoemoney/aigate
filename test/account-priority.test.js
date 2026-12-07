// Per-account selection priority: higher numbers win among eligible accounts.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync, mkdtempSync } from 'node:fs';

const TOKEN = 'test-token-' + crypto.randomBytes(8).toString('hex');
const TMP = mkdtempSync(join(tmpdir(), 'aigate-prio-'));
process.env.AIGATE_TOKEN = TOKEN;
process.env.AIGATE_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.AIGATE_DB = join(TMP, 'prio.db');
process.env.AIGATE_POLL_MS = '0';
process.env.AIGATE_KEY_POLL_MS = '0';
process.env.HOST = '127.0.0.1';
delete process.env.AIGATE_HEADROOM_CUTOFF;
delete process.env.AIGATE_ALLOW_CIDR;
delete process.env.AIGATE_TRUST_PROXY;

const { server, db } = await import('../src/server.js');
const H = { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' };
let base;
const api = (path, method = 'GET', body) => fetch(base + path, { method, headers: H, body: body === undefined ? undefined : JSON.stringify(body) });
const nowS = () => Math.floor(Date.now() / 1000);
const setUsage = (account, pct) => db.prepare("UPDATE accounts SET five_hour_pct=?,seven_day_pct=?,usage_updated=datetime('now'),disabled=0,reauth_needed=0,parked_until=NULL WHERE account=?").run(pct, pct, account);
const setReset = (account, epochS) => db.prepare('UPDATE accounts SET seven_day_reset=? WHERE account=?').run(epochS, account);
const setPriority = (account, p) => db.prepare('UPDATE accounts SET priority=? WHERE account=?').run(p, account);
const setCap = (account, cap) => db.prepare('UPDATE accounts SET cap_pct=? WHERE account=?').run(cap, account);
const setParked = (account, mins = 10) => db.prepare("UPDATE accounts SET parked_until=datetime('now','+" + mins + " minutes') WHERE account=?").run(account);
const resetSelectable = () => db.prepare("UPDATE accounts SET disabled=1 WHERE kind='claude'").run();
const selected = async (qs = '') => { const r = await api('/api/select?host=t' + qs); return r.status === 200 ? (await r.json()).account : null; };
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

test('priority 10 wins over priority 0 even when the zero account resets sooner', async () => {
  resetSelectable();
  assert.equal((await api('/api/accounts', 'POST', { account: 'high', setup_token: 'sk-ant-oat01-high' })).status, 200);
  assert.equal((await api('/api/accounts', 'POST', { account: 'low', setup_token: 'sk-ant-oat01-low' })).status, 200);
  setUsage('high', 30);
  setPriority('high', 10);
  setReset('high', nowS() + 86400);
  setUsage('low', 30);
  setPriority('low', 0);
  setReset('low', nowS() + 3600); // resets sooner, but lower priority
  assert.equal(await selected(), 'high');
});

test('negative priority is only selected when higher ones are over cap or excluded', async () => {
  resetSelectable();
  assert.equal((await api('/api/accounts', 'POST', { account: 'norm', setup_token: 'sk-ant-oat01-norm' })).status, 200);
  assert.equal((await api('/api/accounts', 'POST', { account: 'neg', setup_token: 'sk-ant-oat01-neg' })).status, 200);
  setUsage('norm', 10);
  setPriority('norm', 0);
  setReset('norm', nowS() + 7200);
  setUsage('neg', 10);
  setPriority('neg', -10);
  setReset('neg', nowS() + 1800);
  assert.equal(await selected(), 'norm');
  // push the normal account over the global cutoff
  setUsage('norm', 96);
  assert.equal(await selected(), 'neg');
  // bring it back and verify ?exclude= also funnels selection to the negative one
  setUsage('norm', 10);
  assert.equal(await selected('&exclude=norm'), 'neg');
});

test('an unpolled higher-priority account wins over a polled negative-priority one', async () => {
  resetSelectable();
  assert.equal((await api('/api/accounts', 'POST', { account: 'fresh', setup_token: 'sk-ant-oat01-fresh' })).status, 200);
  assert.equal((await api('/api/accounts', 'POST', { account: 'neg', setup_token: 'sk-ant-oat01-neg' })).status, 200);
  // fresh is unpolled: usage_updated NULL, default 0%, priority 0
  setPriority('fresh', 0);
  setUsage('neg', 10);
  setPriority('neg', -10);
  setReset('neg', nowS() + 1800);
  assert.equal(await selected(), 'fresh');
});

test('a negative-priority account is selected only after higher-priority accounts are parked or over cap', async () => {
  resetSelectable();
  assert.equal((await api('/api/accounts', 'POST', { account: 'high', setup_token: 'sk-ant-oat01-high' })).status, 200);
  assert.equal((await api('/api/accounts', 'POST', { account: 'low', setup_token: 'sk-ant-oat01-low' })).status, 200);
  setUsage('high', 10);
  setPriority('high', 0);
  setUsage('low', 10);
  setPriority('low', -10);
  assert.equal(await selected(), 'high');
  // park the higher-priority account -> negative one becomes the only eligible choice
  setParked('high', 10);
  assert.equal(await selected(), 'low');
  // un-park it and bump it over its own per-account cap -> negative one wins again
  db.prepare("UPDATE accounts SET parked_until=NULL WHERE account='high'").run();
  setCap('high', 50);
  setUsage('high', 55);
  assert.equal(await selected(), 'low');
});

test('PATCH validates and persists priority, and upsert without priority keeps it', async () => {
  resetSelectable();
  assert.equal((await api('/api/accounts', 'POST', { account: 'prio', setup_token: 'sk-ant-oat01-prio' })).status, 200);
  // default priority is exposed
  let row = await accountRow('prio');
  assert.equal(row.priority, 0);
  // validation rejects out-of-range and non-integer values
  for (const bad of [-101, 101, 1.5, 'abc', '50', true]) {
    const r = await api('/api/accounts/prio', 'PATCH', { priority: bad });
    assert.equal(r.status, 400, `priority ${JSON.stringify(bad)}`);
    assert.match((await r.json()).error, /priority/);
  }
  assert.equal((await accountRow('prio')).priority, 0);
  // set a non-zero priority
  let r = await api('/api/accounts/prio', 'PATCH', { priority: 50 });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).priority, 50);
  assert.equal((await accountRow('prio')).priority, 50);
  assert.ok(db.prepare("SELECT 1 FROM access_log WHERE action='account-priority' AND result='priority 50'").get());
  // re-adding the same account without priority must keep the value
  r = await api('/api/accounts', 'POST', { account: 'prio', setup_token: 'sk-ant-oat01-prio-rotated' });
  assert.equal(r.status, 200);
  assert.equal((await accountRow('prio')).priority, 50);
  // an explicit priority on upsert wins
  r = await api('/api/accounts', 'POST', { account: 'prio', setup_token: 'sk-ant-oat01-prio-rotated2', priority: -25 });
  assert.equal(r.status, 200);
  assert.equal((await accountRow('prio')).priority, -25);
  // clearing via PATCH resets to 0 and logs
  r = await api('/api/accounts/prio', 'PATCH', { priority: null });
  assert.equal(r.status, 200);
  assert.equal((await accountRow('prio')).priority, 0);
  assert.ok(db.prepare("SELECT 1 FROM access_log WHERE action='account-priority' AND result='priority cleared'").get());
});

test('POST rejects priority:null and codex accounts preserve priority on upsert', async () => {
  const auth = {
    tokens: {
      id_token: 'a.' + Buffer.from(JSON.stringify({ email: 'p@x.io', exp: 4102444800 })).toString('base64url') + '.c',
      access_token: 'at', refresh_token: 'rt', account_id: 'acct-prio',
    },
  };
  assert.equal((await api('/api/accounts', 'POST', { kind: 'codex', account: 'cxprio', auth_json: auth, priority: null })).status, 400);
  let r = await api('/api/accounts', 'POST', { kind: 'codex', account: 'cxprio', auth_json: auth, priority: 42 });
  assert.equal(r.status, 200);
  assert.equal((await accountRow('cxprio')).priority, 42);
  r = await api('/api/accounts', 'POST', { kind: 'codex', account: 'cxprio', auth_json: auth });
  assert.equal(r.status, 200);
  assert.equal((await accountRow('cxprio')).priority, 42);
});
