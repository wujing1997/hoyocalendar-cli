'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { createClient } = require('./cloud-client');
const { runCalendar, cleanup } = require('./cloud-workflow');
const { parseDate } = require('../core/date-utils');

// Match the calendar agent's UTC+8 clock, even on a VM running in UTC.
function today() {
  return new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
}

const help = [
  'hoyocalendar cloud login --device  浏览器批准后执行 cloud status',
  'hoyocalendar cloud login --email EMAIL [--password-stdin] | login --credentials-stdin',
  'hoyocalendar cloud status | logout',
  'hoyocalendar cloud list --from YYYY-MM-DD [--to YYYY-MM-DD] [--query 关键词]',
  'hoyocalendar cloud prepare --title 标题 --date YYYY-MM-DD [--time HH:MM] [--reminder 分钟] [--duration 分钟]',
  '  其他字段 --location 地点 --note 备注 --calendar 日历名 --urgency normal|high',
  'hoyocalendar cloud prepare --action update|delete --id UUID --scope all|single|future|past [--on YYYY-MM-DD] [字段]',
  'hoyocalendar cloud prepare --action complete|reopen --id UUID --on YYYY-MM-DD',
  'hoyocalendar cloud prepare --json-stdin',
  'hoyocalendar cloud plan --message "日程指令" [--date YYYY-MM-DD] [--no-preferences]',
  'hoyocalendar cloud apply --request-id UUID [--select 1,3] --confirm',
  'hoyocalendar cloud discard --request-id UUID',
  'prepare 和 plan 只生成草案。用户同意后才可 apply。多项候选必须显式指定编号，编号从 1 开始。',
].join('\n');

const options = {
  login: ['device', 'email', 'password-stdin', 'credentials-stdin'],
  logout: [], status: [],
  list: ['from', 'to', 'query'],
  prepare: ['action', 'id', 'scope', 'on', 'title', 'date', 'time', 'reminder',
    'location', 'note', 'duration', 'calendar', 'urgency', 'json-stdin'],
  plan: ['message', 'date', 'no-preferences'],
  apply: ['request-id', 'select', 'confirm'],
  discard: ['request-id'],
};
const flags = new Set(['device', 'password-stdin', 'credentials-stdin', 'json-stdin', 'no-preferences', 'confirm']);

async function readPipe(input) {
  if (input.isTTY) throw new Error('请通过私密的标准输入管道传入数据。');
  input.setEncoding('utf8');
  let value = '';
  for await (const chunk of input) {
    value += chunk;
    if (value.length > 65536) throw new Error('输入过长。');
  }
  return value.replace(/\r?\n$/, '');
}

async function jsonInput(input) {
  const data = await readPipe(input);
  try { return JSON.parse(data); }
  catch { throw new Error('标准输入需要有效的 JSON。'); }
}

async function credentials(args, input) {
  if (args['credentials-stdin']) {
    if (Object.keys(args).length !== 1) throw new Error('请仅使用 --credentials-stdin。');
    const value = await jsonInput(input);
    return { email: value?.email, password: value?.password };
  }
  if (!args.email) throw new Error('请指定 --email，切勿将密码写入参数。');
  if (args['password-stdin']) return { email: args.email, password: await readPipe(input) };
  if (!input.isTTY) throw new Error('请在自己的终端登录，或使用受保护的标准输入。');
  const { createInterface } = require('node:readline/promises');
  const { Writable } = require('node:stream');
  const silent = new Writable({ write(chunk, encoding, done) { done(); } });
  const rl = createInterface({ input, output: silent, terminal: true, historySize: 0 });
  const abort = new AbortController();
  rl.once('SIGINT', () => abort.abort());
  process.stderr.write('HoYoCalendar 密码（不回显）: ');
  try { return { email: args.email, password: await rl.question('', { signal: abort.signal }) }; }
  finally { rl.close(); process.stderr.write('\n'); }
}

function directAction(args) {
  const type = args.action ?? 'create';
  if (!['create', 'update', 'delete', 'complete', 'reopen'].includes(type)) throw new Error('操作类型无效。');
  const fields = {};
  for (const key of ['title', 'time', 'date', 'location', 'note', 'calendar', 'urgency']) {
    if (args[key] !== undefined) fields[key === 'title' ? 'event' : key] = args[key];
  }
  for (const [key, field] of [['duration', 'targetDurationMinutes'], ['reminder', 'reminderAdvanceMinutes']]) {
    if (args[key] === undefined) continue;
    if (!/^\d+$/.test(args[key]) || !Number.isSafeInteger(Number(args[key]))) throw new Error(key + ' 需要整数分钟。');
    fields[field] = Number(args[key]);
  }
  if (type === 'create') {
    if ('id' in args || 'on' in args || 'scope' in args) throw new Error('新增不能指定目标 ID、范围或生效日。');
    return { type, event: fields };
  }
  if (!args.id) throw new Error('先使用 cloud list 确认目标日程的 id。');
  if (type !== 'update' && Object.keys(fields).length) throw new Error('该操作不接受日程修改字段。');
  const action = { type, id: args.id };
  if (type === 'update') action.updates = fields;
  if (['update', 'delete'].includes(type)) {
    if (!args.scope) throw new Error('请明确 --scope，普通日程使用 all。');
    action.scope = args.scope;
  } else if (args.scope) {
    throw new Error('完成或恢复时使用 --on 指定日期。');
  }
  if (args.on !== undefined) action.effective_date = args.on;
  return action;
}

function privateDir(home) {
  const dir = path.join(home, '.hoyocalendar-cli');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
    throw new Error('请使用本人独占的 ~/.hoyocalendar-cli 目录，Linux 权限应为 700。');
  }
  return dir;
}

async function runCloud(argv, { home = os.homedir(), input = process.stdin, client: provided } = {}) {
  const [cmd, ...rest] = argv;
  if (!cmd || ['--help', '-h', 'help'].includes(cmd)) return help;
  if (!Object.hasOwn(options, cmd)) throw new Error(help);
  const schema = Object.fromEntries(options[cmd].map(key => [key, { type: flags.has(key) ? 'boolean' : 'string' }]));
  let args;
  try {
    const parsed = parseArgs({ args: rest, options: schema, tokens: true });
    const names = parsed.tokens.filter(t => t.kind === 'option').map(t => t.name);
    if (new Set(names).size !== names.length) throw new Error();
    args = parsed.values;
  } catch { throw new Error('参数无效或重复，请查看 hoyocalendar cloud --help。'); }
  if (cmd === 'apply' && !args.confirm) throw new Error('需要明确同意后添加 --confirm。');
  if (cmd === 'plan') {
    args.date ??= today();
    if (!parseDate(args.date) || !args.message?.trim() || args.message.length > 2000) throw new Error('需要有效日期和 1–2000 字的日程指令。');
  }
  if (cmd === 'prepare') {
    if (args['json-stdin'] && Object.keys(args).length !== 1) throw new Error('请单独使用 --json-stdin。');
    args.operation = args['json-stdin'] ? await jsonInput(input) : directAction(args);
  }
  if (args.device && Object.keys(args).length !== 1) throw new Error('请单独使用 --device。');
  const login = cmd === 'login' && !args.device ? await credentials(args, input) : null;
  const dir = privateDir(home);
  // Serialize refresh-token rotation and approval of the same request across CLI processes.
  const lock = path.join(dir, 'busy.lock');
  try { fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 }); }
  catch { throw new Error('云端会话正忙，请稍后重试。若上次程序异常退出，请先检查 busy.lock。'); }
  try {
    const client = provided || createClient({ dir });
    cleanup(dir);
    if (args.device) return await client.startDevice();
    if (cmd === 'login') return await client.login(login);
    if (cmd === 'logout') {
      try { return await client.logout(); } finally { cleanup(dir, true); }
    }
    const pending = await client.finishDevice?.();
    if (pending) {
      if (cmd === 'status') return pending;
      throw new Error('等待本人授权，请用 cloud status 检查进度。');
    }
    const user = await client.me();
    if (cmd === 'status') return { ready: true, mode: 'cloud', accountId: user.id, timeZone: 'Asia/Shanghai', today: today() };
    return await runCalendar({ client, dir, userId: user.id, cmd, args });
  } finally {
    fs.unlinkSync(lock);
  }
}

module.exports = { runCloud };
