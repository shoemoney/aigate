import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { createClaudePool } from '../src/claude-pool.js';
import { makeVault } from '../src/lib.js';

const BASE = Date.UTC(2026, 9, 23);
const quota = (five = 0, seven = 0, reset = BASE + 86400000) => [
  'anthropic-ratelimit-unified-5h-utilization', String(five),
  'anthropic-ratelimit-unified-7d-utilization', String(seven),
  'anthropic-ratelimit-unified-5h-reset', String((BASE + 18000000) / 1000),
  'anthropic-ratelimit-unified-7d-reset', String(reset / 1000),
];

async function fixture(t, options = {}) {
  const db = new DatabaseSync(':memory:');
  const vault = makeVault(randomBytes(32));
  db.exec(`CREATE TABLE accounts(account TEXT PRIMARY KEY,label TEXT,token_enc TEXT,kind TEXT DEFAULT 'claude',token_exp INTEGER,
    disabled INTEGER DEFAULT 0,reauth_needed INTEGER DEFAULT 0,parked_until TEXT,
    five_hour_pct REAL DEFAULT 0,seven_day_pct REAL DEFAULT 0,five_hour_reset REAL,seven_day_reset REAL,usage_updated TEXT,cap_pct INTEGER,
    priority INTEGER NOT NULL DEFAULT 0)`);
  let now = BASE;
  const pool = await createClaudePool({ db, ...vault, clock: () => now, probe: async () => ({ status: 200, rawHeaders: quota(), observedAt: now }), ...options });
  t.after(async () => { await pool.stop(); db.close(); });
  return {
    db, pool, now: () => now, advance: ms => { now += ms; },
    add: (name, token = 'sk-ant-oat01-test-' + name, extra = {}) => {
      db.prepare('INSERT INTO accounts(account,label,token_enc,kind,disabled,reauth_needed,parked_until,token_exp,priority) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(name, name, vault.encrypt(token), extra.kind || 'claude', extra.disabled || 0, extra.reauth_needed || 0, extra.parked_until || null, extra.token_exp || null, extra.priority ?? 0);
      if (extra.cap_pct != null) db.prepare('UPDATE accounts SET cap_pct=? WHERE account=?').run(extra.cap_pct, name);
    },
  };
}

test('priority 10 is acquired over priority 0 even when the zero account resets sooner', async t => {
  const f = await fixture(t);
  f.add('high', undefined, { priority: 10 });
  f.add('low', undefined, { priority: 0 });
  f.pool.observeHeaders('high', quota(0, 0, BASE + 200000));
  f.pool.observeHeaders('low', quota(0, 0, BASE + 100000));
  const st = f.pool.status();
  assert.equal(st.next_account, 'high');
  const lease = f.pool.acquire();
  assert.equal(lease.account, 'high');
  f.pool.release(lease);
});

test('priority -10 is only selected when higher priority accounts are ineligible', async t => {
  const f = await fixture(t);
  f.add('high', undefined, { priority: 10 });
  f.add('mid', undefined, { priority: 0 });
  f.add('low', undefined, { priority: -10 });
  for (const name of ['high', 'mid', 'low']) f.pool.observeHeaders(name, quota(0, 0, BASE + 86400000));
  assert.equal(f.pool.status().next_account, 'high');
  assert.equal(f.pool.acquire().account, 'high');
  f.pool.observeHeaders('high', quota(0.5, 0.5, BASE + 86400000), { status: 200 });
  f.db.prepare('UPDATE accounts SET cap_pct=? WHERE account=?').run(40, 'high');
  assert.equal(f.pool.status().next_account, 'mid');
  assert.equal(f.pool.acquire().account, 'mid');
  f.pool.observeHeaders('mid', quota(0.5, 0.5, BASE + 86400000), { status: 200 });
  f.db.prepare('UPDATE accounts SET cap_pct=? WHERE account=?').run(40, 'mid');
  assert.equal(f.pool.status().next_account, 'low');
  assert.equal(f.pool.acquire().account, 'low');
});
