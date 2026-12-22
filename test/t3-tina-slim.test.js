// clients/t3-tina-slim.py: tool-carrying requests are trimmed, everything else passes through untouched.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';

const SLIM = join(dirname(fileURLToPath(import.meta.url)), '..', 'clients', 't3-tina-slim.py');

test('trims system text and foreign tools, keeps auth, leaves tool-less requests alone', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'tina-slim-'));
  mkdirSync(join(home, '.config/t3-tina'), { recursive: true });
  writeFileSync(join(home, '.config/t3-tina/proxy-note.md'), 'SHORT NOTE\n');
  const hits = [];
  const upstream = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    hits.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(raw) });
    res.end('{"ok":true}');
  }).listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const child = spawn('python3', ['-I', SLIM, `http://127.0.0.1:${upstream.address().port}`, String(process.pid)], { env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => { child.kill(); upstream.close(); rmSync(home, { recursive: true, force: true }); });
  const port = Number(String((await once(child.stdout, 'data'))[0]).trim());
  const send = (body) => fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', headers: { authorization: 'Bearer x' }, body: JSON.stringify(body) }).then((r) => r.json());
  const tool = (name) => ({ type: 'function', function: { name } });
  const user = { role: 'user', content: 'hi' };

  assert.deepEqual(await send({ model: 'm', messages: [{ role: 'system', content: 'long' }, user], tools: [tool('bash'), tool('edit'), tool('cua-driver_click')] }), { ok: true });
  assert.equal(hits[0].url, '/v1/chat/completions');
  assert.equal(hits[0].auth, 'Bearer x');
  assert.deepEqual(hits[0].body.messages, [{ role: 'system', content: 'SHORT NOTE' }, user]);
  assert.deepEqual(hits[0].body.tools.map((x) => x.function.name), ['bash', 'cua-driver_click']);

  const plain = { model: 'm', messages: [{ role: 'system', content: 'title' }, user] };
  await send(plain);
  assert.deepEqual(hits[1].body, plain);
});
