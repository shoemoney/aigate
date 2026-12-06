import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { BASH } from './helpers/bash32.js';
const exec = promisify(execFile);

for (const mode of [undefined, '0', '1']) for (const print of [false, true]) test(`client Code Mode=${mode}, print=${print}: requests full only when enabled and exports the right token`, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'aigate-claude-full-client-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, '.claude'));
  // Prove the existing MCP-preserving strip still works against a scratch home.
  writeFileSync(join(home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'shadow' }, mcpOAuth: { keep: true } }));
  const binary = join(home, 'claude');
  writeFileSync(binary, '#!/bin/bash\nprintf "%s\\n" "$CLAUDE_CODE_OAUTH_TOKEN"\n', { mode: 0o700 });
  const calls = [];
  const server = http.createServer((req, res) => {
    calls.push(req.url);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.url.startsWith('/api/select') ? { account: 'one', setup_token: 'setup-fixture', oauth_access_token: 'full-fixture', oauth_expires_at: 1900000000000 } : []));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); t.after(() => server.close());
  const clientEnv = { ...process.env };
  delete clientEnv.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE;
  if (mode !== undefined) clientEnv.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE = mode;
  const running = exec(BASH, [resolve('clients/aigate-run.sh'), ...(print ? ['-p', 'hello'] : [])], {
    env: { ...clientEnv, HOME: home, AIGATE_URL: `http://127.0.0.1:${server.address().port}`, AIGATE_TOKEN: 'fixture', AIGATE_CLAUDE_BIN: binary }, timeout: 10000,
  });
  running.child.stdin.end();
  const result = await running;
  assert.equal(result.stdout.trim(), mode === '1' ? 'full-fixture' : 'setup-fixture');
  const url = new URL(calls.find((u) => u.startsWith('/api/select')), 'http://local');
  assert.equal(url.searchParams.get('full'), mode === '1' ? '1' : null);
  assert.ok(!result.stderr.includes('Code Mode will not start'));
  assert.equal(result.stderr.includes('do not run /login'), mode === '1');
  if (mode === '1') assert.ok(result.stderr.includes(new Date(1900000000000).toISOString().replace('.000Z', '+00:00')));
  assert.deepEqual(JSON.parse(readFileSync(join(home, '.claude', '.credentials.json'))), { mcpOAuth: { keep: true } });
});

test('client missing full login falls back, warns once across retries, and preserves excludes/parking', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'aigate-claude-full-retry-')); t.after(() => rmSync(home, { recursive: true, force: true }));
  const binary = join(home, 'claude');
  writeFileSync(binary, '#!/bin/bash\nif [ "$AIGATE_ACCOUNT" = one ]; then echo "usage limit" >&2; exit 1; fi\nprintf "%s\\n" "$CLAUDE_CODE_OAUTH_TOKEN"\n', { mode: 0o700 });
  const calls = [];
  const server = http.createServer((req, res) => {
    calls.push(req.url); res.setHeader('content-type', 'application/json');
    const two = req.url.includes('exclude=one');
    res.end(JSON.stringify(req.url.startsWith('/api/select') ? { account: two ? 'two' : 'one', setup_token: two ? 'setup-two' : 'setup-one', full_unavailable: 'not_present' } : {}));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); t.after(() => server.close());
  const running = exec(BASH, [resolve('clients/aigate-run.sh'), '-p', 'hello'], {
    env: { ...process.env, HOME: home, AIGATE_URL: `http://127.0.0.1:${server.address().port}`, AIGATE_TOKEN: 'fixture', AIGATE_CLAUDE_BIN: binary, CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '1' }, timeout: 10000,
  });
  running.child.stdin.end();
  const result = await running;
  assert.equal(result.stdout.trim(), 'setup-two');
  assert.equal(result.stderr.match(/Code Mode will not start/g)?.length, 1);
  assert.ok(calls.includes('/api/events/limit'));
  const picks = calls.filter((u) => u.startsWith('/api/select'));
  assert.equal(picks.length, 2); assert.ok(picks.every((u) => u.includes('full=1'))); assert.ok(picks[1].includes('exclude=one'));
});

// Interactive rotation: the fake /api/accounts reports a different oauth_expires_at than the one handed out.
async function rotationRun(t, { codeMode, answer, accountsExp }) {
  const home = mkdtempSync(join(tmpdir(), 'aigate-claude-rotate-')); t.after(() => rmSync(home, { recursive: true, force: true }));
  const argvLog = join(home, 'argv.log'); const ttyFile = join(home, 'tty');
  if (answer !== null) writeFileSync(ttyFile, answer);
  const binary = join(home, 'claude');
  writeFileSync(binary, `#!/bin/bash\necho "ARGV:$*" >> "${argvLog}"\nexit 7\n`, { mode: 0o700 });
  const calls = []; let selects = 0;
  const server = http.createServer((req, res) => {
    calls.push(req.url); res.setHeader('content-type', 'application/json');
    // after a rotation, a fresh select hands out the renewed expiry (what the real server does)
    if (req.url.startsWith('/api/select')) selects++;
    res.end(JSON.stringify(req.url.startsWith('/api/select') ? { account: 'one', setup_token: 'setup-fixture', oauth_access_token: 'full-fixture', oauth_expires_at: selects > 1 ? accountsExp : 1900000000000 }
      : req.url === '/api/accounts' ? [{ account: 'one', five_hour_pct: 1, seven_day_pct: 1, oauth_expires_at: accountsExp }] : {}));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); t.after(() => server.close());
  const env = { ...process.env, HOME: home, AIGATE_URL: `http://127.0.0.1:${server.address().port}`, AIGATE_TOKEN: 'fixture', AIGATE_CLAUDE_BIN: binary, AIGATE_TTY: ttyFile };
  delete env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE;
  if (codeMode) env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE = '1';
  const running = exec(BASH, [resolve('clients/aigate-run.sh')], { env, timeout: 10000 }).catch((e) => e);
  const result = await running;
  const argv = readFileSync(argvLog, 'utf8').trim().split('\n');
  return { result, argv, calls };
}

test('rotated login + answer y: claude is relaunched with --continue, no exclude, no limit report', async (t) => {
  const { result, argv, calls } = await rotationRun(t, { codeMode: true, answer: 'y\n', accountsExp: 1900003600000 });
  assert.ok(result.stderr.includes("login was renewed while this session ran"));
  assert.ok(result.stderr.includes('Resume this conversation on a fresh token? [Y/n]'));
  assert.equal(argv.length, 2); assert.ok(!argv[0].includes('--continue')); assert.ok(argv[1].includes('--continue'));
  const picks = calls.filter((u) => u.startsWith('/api/select'));
  assert.equal(picks.length, 2); assert.ok(picks.every((u) => new URL(u, 'http://local').searchParams.get('exclude') === ''));
  assert.ok(!calls.includes('/api/events/limit'));
});

test('rotated login + answer n: exits with claude\'s exit code after one run', async (t) => {
  const { result, argv } = await rotationRun(t, { codeMode: true, answer: 'n\n', accountsExp: 1900003600000 });
  assert.equal(argv.length, 1); assert.equal(result.code, 7);
});

test('rotated login + no tty answer: exits with claude\'s exit code', async (t) => {
  const { result, argv } = await rotationRun(t, { codeMode: true, answer: null, accountsExp: 1900003600000 });
  assert.equal(argv.length, 1); assert.equal(result.code, 7);
});

test('unrotated login: claude runs once and no resume prompt appears', async (t) => {
  const { result, argv } = await rotationRun(t, { codeMode: true, answer: 'y\n', accountsExp: 1900000000000 });
  assert.equal(argv.length, 1); assert.equal(result.code, 7);
  assert.ok(!result.stderr.includes('Resume this conversation'));
});

test('setup-token session (Code Mode off) never prompts whatever the accounts list shows', async (t) => {
  const { result, argv } = await rotationRun(t, { codeMode: false, answer: 'y\n', accountsExp: 1900003600000 });
  assert.equal(argv.length, 1); assert.equal(result.code, 7);
  assert.ok(!result.stderr.includes('Resume this conversation'));
});
