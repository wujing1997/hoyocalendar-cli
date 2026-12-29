#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { parseArgs } = require('node:util');
const { proposal } = require('./proposal');

const help = [
  'hoyocalendar cloud --help  云端日历与日程助手（适用于 Muse）',
  'hoyocalendar skill | --version',
  'hoyocalendar status',
  'hoyocalendar prepare --title "项目复盘" --date YYYY-MM-DD [--time HH:MM] [--reminder MINUTES]',
  'hoyocalendar add <same options> --request-id UUID --confirm',
  'prepare 只生成本地时间的草案。add 在当前桌面日历中保存。重试时使用相同 request-id。',
].join('\n');

async function run(argv) {
  const [command, ...args] = argv;
  if (!command || ['help', '--help', '-h'].includes(command)) return help;
  if (command === 'cloud') return require('./cloud').runCloud(args);
  if (command === '--version') return require('../../package.json').version;
  if (command === 'skill') {
    const file = path.join(__dirname, '../../skills/hoyocalendar/SKILL.md');
    return fs.readFileSync(fs.existsSync(file) ? file : path.join(__dirname, '../../../../SKILL.md'), 'utf8');
  }
  if (!['status', 'prepare', 'add'].includes(command)) throw new Error(help);
  const options = {};
  if (command !== 'status') {
    for (const name of ['title', 'date', 'time', 'reminder']) options[name] = { type: 'string' };
  }
  if (command === 'add') {
    options['request-id'] = { type: 'string' };
    options.confirm = { type: 'boolean' };
  }
  const { values } = parseArgs({ args, options });
  let payload = { command };
  if (command !== 'status') {
    const fields = { ...values, reminder: Number(values.reminder ?? 0) };
    const event = proposal(fields);
    if (command === 'prepare') return { requestId: randomUUID(), event };
    if (!values.confirm || !values['request-id']) throw new Error('需要 --confirm 和 --request-id');
    payload = { ...fields, command, requestId: values['request-id'] };
  }
  const endpoint = path.join(process.env.APPDATA || process.env.HOME, 'HoyoCalendar', 'agent-endpoint.json');
  let response;
  try {
    const { port, token } = JSON.parse(fs.readFileSync(endpoint, 'utf8'));
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid endpoint');
    response = await fetch('http://127.0.0.1:' + port + '/', {
      method: 'POST', redirect: 'error', headers: { Authorization: 'Bearer ' + token },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(6500),
    });
  } catch {
    throw new Error('未收到桌面端响应。请打开支持 CLI 的 HoYoCalendar 后使用同一 request-id 重试。');
  }
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '桌面端请求失败');
  return result;
}

run(process.argv.slice(2)).then(result => {
  console.log(typeof result === 'string' ? result : JSON.stringify(result));
}).catch(error => {
  console.error(JSON.stringify({ error: error.message }));
  process.exitCode = 1;
});
