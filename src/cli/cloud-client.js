'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const ORIGIN = 'https://124.220.210.116';
const LOGIN = '/api/v1/auth/login';
const REFRESH = '/api/v1/auth/refresh';
const LOGOUT = '/api/v1/auth/logout';
const expired = '登录已失效，请重新登录或更新短期访问令牌。';

function responseError(route, status) {
  const reason = {
    401: route === LOGIN ? '邮箱或密码错误。' : expired,
    403: route === LOGIN ? '账号已停用或设备数量已达上限。' : '当前账号无权执行此操作。',
    409: '云端数据已变化，请重新核对。',
    422: '云端请求参数无效。',
    429: '请求过于频繁，请稍后重试。',
  }[status];
  return Object.assign(new Error(reason || '云端请求失败（HTTP ' + status + '）。'), { status });
}

function validToken(value) {
  return typeof value === 'string' && /^[\x21-\x7e]+$/.test(value);
}

function createClient({ dir, fetchImpl = globalThis.fetch, env = process.env }) {
  const file = path.join(dir, 'cloud-session.json');
  const pendingFile = path.join(dir, 'device-pending.json');
  // Never fall back to another account if an injected credential is invalid.
  const external = env.HOYOCALENDAR_ACCESS_TOKEN;
  let session;
  let refreshing;

  async function send(route, body, token) {
    if (typeof route !== 'string' || !route.startsWith('/api/v1/') ||
        !new URL(route, ORIGIN).pathname.startsWith('/api/v1/')) {
      throw new Error('云端请求路径无效。');
    }
    const headers = { Accept: 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let response;
    try {
      response = await fetchImpl(ORIGIN + route, {
        method: body === undefined ? 'GET' : 'POST',
        redirect: 'error',
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(route === '/api/v1/agent/plan' ? 90000 : 30000),
      });
    } catch {
      throw new Error('未收到云端响应。请检查网络，写入重试时沿用原请求编号。');
    }
    // FastAPI validation errors can echo submitted values, including passwords.
    if (!response.ok) {
      // Drain no error content into the process; release the HTTP connection.
      try { await response.body?.cancel(); } catch { /* already closed */ }
      throw responseError(route, response.status);
    }
    if (response.status === 204) return null;
    try {
      return await response.json();
    } catch {
      throw new Error('无法解析云端响应，写入重试时沿用原请求编号。');
    }
  }

  function readSession() {
    if (external !== undefined) {
      if (!validToken(external)) throw new Error('短期访问令牌格式无效。');
      return { access: external };
    }
    if (session) return session;
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (validToken(saved.access) && validToken(saved.refresh) &&
          Number.isFinite(saved.expiresAt) && typeof saved.device === 'string') {
        session = saved;
        return saved;
      }
    } catch (error) {
      if (error.code === 'ENOENT') return null;
    }
    throw new Error('本地会话无法读取，请检查会话目录权限或重新登录。');
  }

  function saveSession(data, device) {
    if (!validToken(data?.access_token) || !validToken(data.refresh_token) ||
        !Number.isSafeInteger(data.expires_in) || data.expires_in <= 0) {
      throw new Error('登录响应无效，请重新登录。');
    }
    const next = {
      access: data.access_token, refresh: data.refresh_token, device,
      expiresAt: Date.now() + data.expires_in * 1000,
    };
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, file);
      session = next;
      return next;
    } catch {
      fs.rmSync(temp, { force: true });
      throw new Error('无法保存登录状态，请检查会话目录权限并重新登录。');
    }
  }

  function forget() {
    fs.rmSync(file, { force: true });
    session = null;
  }

  function refresh(previous) {
    // The CLI serializes separate processes. Concurrent requests within the
    // same invocation also have to share one refresh-token rotation.
    if (refreshing) return refreshing;
    if (!session) throw new Error(expired);
    if (previous !== session) return session;
    refreshing = send(REFRESH, { refresh_token: previous.refresh })
      .then(data => saveSession(data, previous.device))
      .catch(error => {
        if ([400, 401, 403].includes(error.status)) forget();
        throw error;
      })
      .finally(() => { refreshing = null; });
    return refreshing;
  }

  async function request(route, body) {
    let auth = readSession();
    if (!auth) throw new Error('尚未登录 HoYoCalendar 云端。');
    const stale = auth.refresh && auth.expiresAt <= Date.now() + 30000;
    if (stale) auth = await refresh(auth);
    try {
      return await send(route, body, auth.access);
    } catch (error) {
      if (error.status !== 401 || stale || !auth.refresh) throw error;
      const renewed = await refresh(auth);
      return send(route, body, renewed.access);
    }
  }

  function requireManagedSession() {
    if (external !== undefined) throw new Error('请先移除 HOYOCALENDAR_ACCESS_TOKEN，再管理本地会话。');
  }

  function clearPending() {
    fs.rmSync(pendingFile, { force: true });
  }

  function pairingInfo(pair) {
    return {
      ready: false, state: 'pending', verificationUrl: ORIGIN + '/api/v1/auth/device',
      userCode: pair.code, expiresAt: new Date(pair.expires).toISOString(), interval: 5,
      next: '请本人打开授权页，核对短码并登录。批准后在同一环境运行 hoyocalendar cloud status。',
    };
  }

  async function startDevice() {
    requireManagedSession();
    if (readSession()) throw new Error('已有登录会话，请先检查 cloud status。切换账号前需明确退出。');
    if (fs.existsSync(pendingFile)) {
      const info = await finishDevice();
      return info || { ready: true, loggedIn: true };
    }
    const data = await send('/api/v1/auth/device/start', {});
    if (!validToken(data?.device_code) || !/^[A-Z2-9]{5}-[A-Z2-9]{5}$/.test(data.user_code) ||
        data.expires_in !== 600 || data.verification_uri !== ORIGIN + '/api/v1/auth/device') {
      throw new Error('无效的设备授权响应。');
    }
    const pair = {
      secret: data.device_code, code: data.user_code, expires: Date.now() + 600000,
    };
    fs.writeFileSync(pendingFile, JSON.stringify(pair), { mode: 0o600, flag: 'wx' });
    return pairingInfo(pair);
  }

  async function finishDevice() {
    if (external !== undefined || !fs.existsSync(pendingFile)) return null;
    if (readSession()) { clearPending(); return null; }
    let pair;
    try { pair = JSON.parse(fs.readFileSync(pendingFile, 'utf8')); }
    catch { throw new Error('设备授权记录已损坏，请执行 cloud logout 清理。'); }
    const data = pair.expires <= Date.now() ? { state: 'expired' }
      : await send('/api/v1/auth/device/token', { device_code: pair.secret });
    if (data?.state === 'pending') return pairingInfo(pair);
    if (data?.state === 'unavailable') throw new Error('请检查账号是否可用或设备数是否已达上限，再运行 cloud status。');
    if (['expired', 'denied'].includes(data?.state)) {
      clearPending();
      throw new Error(data.state === 'denied' ? '用户已拒绝连接。' : '授权已过期或已被领取。请核对设备列表后重新发起 cloud login --device。');
    }
    saveSession(data, 'Muse · HoYoCalendar CLI ' + String(data?.device_id).slice(0, 8));
    clearPending();
    return null;
  }

  async function login({ email, password }) {
    requireManagedSession();
    if (typeof email !== 'string' || !email.trim() || typeof password !== 'string' || !password) {
      throw new Error('请输入邮箱和密码。');
    }
    // The server reuses device names. Do not rotate another CLI's token.
    let device = 'Muse · HoYoCalendar CLI ' + randomUUID().slice(0, 8);
    try {
      device = readSession()?.device || device;
    } catch {
      // An explicit login can replace a damaged session.
    }
    const data = await send(LOGIN, { email: email.trim(), password, device_name: device });
    saveSession(data, device);
    clearPending();
    return { loggedIn: true };
  }

  async function logout() {
    requireManagedSession();
    try {
      if (readSession()) await request(LOGOUT, {});
    } catch {
      throw new Error('已清除本地会话，未能确认云端撤销。请在日历的设备列表中检查 Muse 会话。');
    } finally {
      forget();
      clearPending();
    }
    return { loggedOut: true };
  }

  async function me() {
    const data = await request('/api/v1/me');
    if (!data?.id || typeof data.id !== 'string' || typeof data.email !== 'string') {
      throw new Error('无法确认云端账号。');
    }
    return { id: data.id, email: data.email };
  }

  return { login, logout, me, request, startDevice, finishDevice };
}

module.exports = { createClient };
