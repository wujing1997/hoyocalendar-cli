'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createClient } = require('../src/cli/cloud-client');

const host = 'https://124.220.210.116';
const credentials = { email: 'test@example.test', password: 'mock-password' };
const account = { id: '00000000-0000-4000-8000-000000000001', email: credentials.email };
const tokens = (n, ttl = 900) => ({
  access_token: 'access-' + n, refresh_token: 'mock-refresh-' + n, expires_in: ttl,
  token_type: 'bearer', device_id: '00000000-0000-4000-8000-000000000002',
});
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hoyo-cloud-test-'));
  const file = path.join(dir, 'cloud-session.json');
  const calls = [];
  const responses = [];
  t.after(() => {
    for (const entry of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, entry));
    fs.rmdirSync(dir);
  });
  async function fetchImpl(url, opts) {
    calls.push({ url, ...opts });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next;
  }
  return { client: (env = {}) => createClient({ dir, fetchImpl, env }), dir, file, calls, responses };
}

test('cloud login keeps a dedicated device and saves only session credentials', async t => {
  const { client, calls, responses, dir, file } = setup(t);
  responses.push(json(tokens(1)), json({ ...account, status: 'active' }),
    json(tokens(2)), new Response(null, { status: 204 }));
  const first = client();
  await assert.rejects(first.me(), /尚未登录/);
  assert.deepEqual(await first.login(credentials), { loggedIn: true });
  assert.deepEqual(fs.readdirSync(dir), ['cloud-session.json']);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const saved = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(saved, /mock-password|test@example/);
  assert.ok(JSON.parse(saved).expiresAt > Date.now());
  assert.deepEqual(await client().me(), account);
  const second = client();
  await second.login(credentials);
  assert.deepEqual(await second.logout(), { loggedOut: true });
  assert.equal(fs.existsSync(file), false);
  await assert.rejects(second.me(), /尚未登录/);
  assert.deepEqual(calls.map(c => [c.url, c.method, c.headers.Authorization]), [
    [host + '/api/v1/auth/login', 'POST', undefined],
    [host + '/api/v1/me', 'GET', 'Bearer access-1'],
    [host + '/api/v1/auth/login', 'POST', undefined],
    [host + '/api/v1/auth/logout', 'POST', 'Bearer access-2'],
  ]);
  const login = JSON.parse(calls[0].body);
  assert.match(login.device_name, /^Muse · HoYoCalendar CLI /);
  assert.deepEqual(login, { ...credentials, device_name: login.device_name });
  assert.equal(calls[0].body, calls[2].body);
  assert.deepEqual(JSON.parse(calls[3].body), {});
  for (const call of calls) {
    assert.equal(call.redirect, 'error');
    assert.ok(call.signal instanceof AbortSignal);
  }
});

test('preemptive refresh rotates once for concurrent operations, then persists the new tokens', async t => {
  const { client, calls, responses, file } = setup(t);
  responses.push(json(tokens(1, 5)), json(tokens(2)), json(account), json(account), json(account));
  const cloud = client();
  await cloud.login(credentials);
  assert.deepEqual(await Promise.all([cloud.me(), cloud.me()]), [account, account]);
  assert.deepEqual(await client().me(), account);
  assert.equal(calls.length, 5);
  assert.equal(calls[1].url, host + '/api/v1/auth/refresh');
  assert.equal(calls[1].headers.Authorization, undefined);
  assert.deepEqual(JSON.parse(calls[1].body), { refresh_token: tokens(1).refresh_token });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).refresh, tokens(2).refresh_token);
  assert.ok(calls.slice(2).every(c => c.headers.Authorization === 'Bearer access-2'));
});

test('401 retries a push only once, with identical data and a refreshed access token', async t => {
  const { client, calls, responses } = setup(t);
  responses.push(json(tokens(1)), json({}, 401), json(tokens(2)), json({}, 401));
  const cloud = client();
  await cloud.login(credentials);
  await assert.rejects(cloud.request('/api/v1/sync/push', { changes: [] }), { status: 401 });
  assert.equal(calls.length, 4);
  assert.equal(calls[1].body, calls[3].body);
  assert.equal(calls[3].headers.Authorization, 'Bearer access-2');
});

test('an injected access token never reads, refreshes or replaces a stored session', async t => {
  const { client, responses, calls, file } = setup(t);
  fs.writeFileSync(file, 'not a session');
  const transient = client({ HOYOCALENDAR_ACCESS_TOKEN: 'mock-injected' });
  responses.push(json(account), json({ detail: 'mock-injected' }, 401));
  assert.deepEqual(await transient.me(), account);
  await assert.rejects(transient.me(), error => error.status === 401 && !error.message.includes('mock-injected'));
  await assert.rejects(transient.logout(), /HOYOCALENDAR_ACCESS_TOKEN/);
  await assert.rejects(transient.login(credentials), /HOYOCALENDAR_ACCESS_TOKEN/);
  await assert.rejects(client({ HOYOCALENDAR_ACCESS_TOKEN: '' }).me(), /令牌格式/);
  await assert.rejects(transient.request('https://example.test/'), /路径/);
  await assert.rejects(transient.request('/api/v1/../../debug'), /路径/);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(c => c.headers.Authorization === 'Bearer mock-injected'));
  assert.equal(fs.readFileSync(file, 'utf8'), 'not a session');
});

test('transient failures retain login, revoked refresh tokens are forgotten, errors do not echo secrets', async t => {
  const { client, calls, responses, file } = setup(t);
  responses.push(json(credentials, 422), json(tokens(1, 1)), new Error('mock-refresh-1'),
    json({ detail: 'mock-refresh-1' }, 401));
  const cloud = client();
  await assert.rejects(cloud.login(credentials), error => error.status === 422 && !/mock-password/.test(error.message));
  assert.equal(fs.existsSync(file), false);
  await cloud.login(credentials);
  await assert.rejects(cloud.me(), error => !error.message.includes('mock-refresh-1'));
  assert.ok(fs.existsSync(file));
  await assert.rejects(cloud.me(), error => error.status === 401 && !error.message.includes('mock-refresh-1'));
  assert.equal(fs.existsSync(file), false);
  assert.equal(calls.length, 4);
});

test('ambiguous write failures are not replayed, and failed logout clears local credentials', async t => {
  const { client, calls, responses, file } = setup(t);
  responses.push(json(tokens(1)), new Error('mock-password'), new Response('bad-json: access-1'), json({}, 503));
  const cloud = client();
  await cloud.login(credentials);
  await assert.rejects(cloud.request('/api/v1/sync/push', { changes: [] }), /未收到云端响应/);
  await assert.rejects(cloud.me(), /无法解析/);
  await assert.rejects(cloud.logout(), /已清除本地会话/);
  assert.equal(calls.length, 4);
  assert.equal(fs.existsSync(file), false);
});

test('device flow keeps the exchange secret local, resumes and persists only the new session', async t => {
  const { client, dir, responses, calls } = setup(t);
  const grant = {
    device_code: 'mock-private-secret', user_code: 'ABCDE-62345',
    verification_uri: host + '/api/v1/auth/device', expires_in: 600,
  };
  responses.push(json(grant), json({ state: 'pending' }), json(tokens(5)), json(account));
  const shown = await client().startDevice();
  assert.equal(shown.userCode, grant.user_code);
  assert.ok(!JSON.stringify(shown).includes(grant.device_code));
  assert.deepEqual(await client().finishDevice(), shown);
  assert.equal(await client().finishDevice(), null);
  assert.equal(JSON.parse(calls[2].body).device_code, grant.device_code);
  assert.deepEqual(fs.readdirSync(dir), ['cloud-session.json']);
  assert.deepEqual(await client().me(), account);
  await assert.rejects(client().startDevice(), /已有登录/);
});

test('rejected and expired requests do not create a session', async t => {
  const { client, dir, responses } = setup(t);
  for (const state of ['denied', 'expired']) {
    responses.push(json({
      device_code: 'mock-private-secret', user_code: 'ABCDE-23456',
      verification_uri: host + '/api/v1/auth/device', expires_in: 600,
    }), json({ state }));
    await client().startDevice();
    await assert.rejects(client().finishDevice(), /拒绝|过期/);
    assert.deepEqual(fs.readdirSync(dir), []);
  }
});
