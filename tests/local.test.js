'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');

const run = promisify(execFile);
const cli = path.resolve(__dirname, '../src/cli/calendar.js');
const title = '检查 “Java” 与 "UI" · 100% & %PATH% | `写作` $(echo) 🗓️';
const fields = ['--title', title, '--date', '2030-03-15', '--time', '09:30', '--reminder', '15'];

async function fixture(t, { offline = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hoyocalendar-cli-local-'));
  const directory = path.join(home, 'HoyoCalendar');
  const endpoint = path.join(directory, 'agent-endpoint.json');
  fs.mkdirSync(directory);
  t.after(() => {
    fs.rmSync(endpoint, { force: true });
    fs.rmdirSync(directory);
    fs.rmdirSync(home);
  });

  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(HOYOCALENDAR_|APPDATA$|LOCALAPPDATA$|HOME$|USERPROFILE$|XDG_CONFIG_HOME$)/i.test(key)));
  Object.assign(env, { APPDATA: home, LOCALAPPDATA: home, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home });
  const invoke = async (...args) => {
    const { stdout } = await run(process.execPath, [cli, ...args], { env, cwd: home, timeout: 10000 });
    return JSON.parse(stdout);
  };
  if (offline) return { invoke };

  const token = randomUUID();
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    req.setEncoding('utf8');
    for await (const part of req) body += part;
    const authorized = req.headers.authorization === 'Bearer ' + token;
    const payload = JSON.parse(body);
    requests.push({ method: req.method, url: req.url, authorized, payload });
    res.writeHead(authorized ? 200 : 403, { 'Content-Type': 'application/json', Connection: 'close' });
    if (!authorized) return res.end(JSON.stringify({ error: '访问被拒绝' }));
    res.end(JSON.stringify(payload.command === 'status' ? { ready: true } : { id: 123, created: true }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const setToken = value => fs.writeFileSync(endpoint, JSON.stringify({ port: server.address().port, token: value }));
  setToken(token);
  return { invoke, requests, setToken };
}

test('prepare works offline and preserves literal titles, local time and reminder minutes', async t => {
  const { invoke } = await fixture(t, { offline: true });
  const draft = await invoke('prepare', ...fields);
  assert.match(draft.requestId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
  assert.deepEqual(draft.event, { event: title, date: '2030-03-15', time: '09:30', reminderAdvanceMinutes: 15 });
  const allDay = ['--title', '全天事项', '--date', '2030-03-16'];
  const { event } = await invoke('prepare', ...allDay);
  assert.equal(event.time, '');
  assert.equal(event.reminderAdvanceMinutes, 0);
  await assert.rejects(invoke('prepare', ...allDay, '--reminder', '10'));
});

test('status defaults to the authenticated local desktop and reports rejection', async t => {
  const { invoke, requests, setToken } = await fixture(t);
  assert.deepEqual(await invoke('status'), { ready: true });
  assert.deepEqual(requests, [{ method: 'POST', url: '/', authorized: true, payload: { command: 'status' } }]);
  const wrongToken = randomUUID();
  setToken(wrongToken);
  await assert.rejects(invoke('status'), error => {
    assert.match(error.stderr, /访问被拒绝/);
    assert.ok(!error.stderr.includes(wrongToken));
    return true;
  });
  assert.equal(requests[1].authorized, false);
});

test('only a confirmed add with the proposal ID reaches the local desktop', async t => {
  const { invoke, requests } = await fixture(t);
  const { requestId } = await invoke('prepare', ...fields);
  await assert.rejects(invoke('add', ...fields, '--request-id', requestId));
  await assert.rejects(invoke('add', ...fields, '--confirm'));
  assert.equal(requests.length, 0);
  const result = await invoke('add', ...fields, '--request-id', requestId, '--confirm');
  assert.deepEqual(result, { id: 123, created: true });
  assert.equal(requests.length, 1);
  const [{ method, url, authorized, payload }] = requests;
  assert.equal(method, 'POST');
  assert.equal(url, '/');
  assert.equal(authorized, true);
  assert.equal(payload.command, 'add');
  assert.equal(payload.confirm, true);
  assert.equal(payload.requestId, requestId);
  assert.equal(payload.title, title);
  assert.equal(payload.date, '2030-03-15');
  assert.equal(payload.time, '09:30');
  assert.equal(payload.reminder, 15);
});
