'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { Readable } = require('node:stream');
const { runCloud } = require('../src/cli/cloud');

const date = '2027-02-23';
const title = '跟进项目';
const create = ['prepare', '--title', title, '--date', date, '--time', '12:00', '--reminder', '10'];
const approval = (d, ...rest) => ['apply', '--request-id', d.requestId, '--confirm', ...rest];

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hoyo-cli-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const rows = new Map();
  const calls = { pushes: [], receipts: [], plans: [] };
  const client = {
    userId: randomUUID(), actions: [],
    async me() { return { id: this.userId }; },
    async request(route, body) {
      if (route === '/api/v1/sync/snapshot') return { events: structuredClone([...rows.values()]) };
      if (route === '/api/v1/agent/plan') {
        if (body.receipts) {
          calls.receipts.push(body);
          if (this.receiptError) throw new Error('receipt offline');
          return {};
        }
        calls.plans.push(body);
        return {
          configured: true, plan_id: randomUUID(), message: '计划', preferenceLabels: ['上午'],
          actions: structuredClone(this.actions),
        };
      }
      assert.equal(route, '/api/v1/sync/push');
      assert.equal(body.changes.length, 1);
      const change = body.changes[0];
      calls.pushes.push(change);
      const { eventId, operationId, version, data, op, baseVersion } = change;
      if (this.conflict || (rows.get(eventId)?.version || 0) !== baseVersion) {
        return { results: [{ eventId, status: 'conflict' }] };
      }
      const row = { eventId, operationId, version, deleted: op === 'delete', data };
      rows.set(eventId, row);
      if (this.loseReply === calls.pushes.length) throw new Error('timeout');
      return { results: [{ ...row, status: 'applied' }] };
    },
  };
  const invoke = (...args) => runCloud(args, { home, client });
  const json = obj => runCloud(['prepare', '--json-stdin'], { home, client, input: Readable.from([JSON.stringify(obj)]) });
  const file = d => path.join(home, '.hoyocalendar-cli', 'draft-' + d.requestId + '.json');
  return { ...calls, client, rows, invoke, json, file };
}

test('prepare, approve, list, reschedule, complete, reopen and delete in the cloud', async t => {
  const { invoke, rows, file, pushes } = fixture(t);
  const draft = await invoke(...create);
  assert.equal(draft.saved, false);
  assert.equal(draft.actions[0].after.reminderAdvanceMinutes, 10);
  await assert.rejects(invoke('apply', '--request-id', draft.requestId), /confirm/);
  assert.equal(rows.size, 0);
  const saved = await invoke(...approval(draft));
  assert.equal(saved.saved, true);
  assert.ok(!fs.readFileSync(file(draft), 'utf8').includes(title));
  assert.deepEqual(await invoke(...approval(draft)), saved);
  const [id] = saved.results[0].eventIds;
  assert.equal((await invoke('list', '--from', date, '--query', title)).events[0].id, id);
  const edit = ['prepare', '--action', 'update', '--id', id];
  await assert.rejects(invoke(...edit, '--time', '14:00'), /scope/);
  const move = await invoke(...edit, '--scope', 'all', '--time', '14:00');
  assert.equal(move.actions[0].before.time, '12:00');
  assert.equal(move.actions[0].after.time, '14:00');
  await invoke(...approval(move));
  for (const type of ['complete', 'reopen']) {
    const toggle = await invoke('prepare', '--action', type, '--id', id, '--on', date);
    await invoke(...approval(toggle));
    assert.equal(rows.get(id).data.isCompleted, type === 'complete');
    assert.equal(rows.get(id).data.time, '14:00');
  }
  const removal = await invoke('prepare', '--action', 'delete', '--id', id, '--scope', 'all');
  assert.equal(removal.actions[0].after, null);
  await invoke(...approval(removal));
  assert.deepEqual((await invoke('list', '--from', date)).events, []);
  assert.equal(pushes.length, 5);
  assert.equal(rows.get(id).deleted, true);
});

test('a draft is private to the account, expires and cannot be applied after discard', async t => {
  const { invoke, client, file, pushes } = fixture(t);
  const draft = await invoke(...create);
  const account = client.userId;
  client.userId = randomUUID();
  await assert.rejects(invoke(...approval(draft)), /账号/);
  client.userId = account;
  const f = file(draft);
  if (process.platform !== 'win32') assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f)), expiresAt: Date.now() - 1 }));
  await assert.rejects(invoke(...approval(draft)), /过期/);
  const other = await invoke(...create);
  assert.equal((await invoke('discard', '--request-id', other.requestId)).discarded, true);
  await assert.rejects(invoke(...approval(other)), /决定/);
  await assert.rejects(invoke('discard', '--request-id', '../cloud-session'), /request-id/);
  assert.equal(pushes.length, 0);
});

test('resume after lost acknowledgement, reject stale changes and server conflicts', async t => {
  const { invoke, client, rows, pushes } = fixture(t);
  const draft = await invoke(...create);
  client.loseReply = 1;
  await assert.rejects(invoke(...approval(draft)), /timeout/);
  const [id] = (await invoke(...approval(draft))).results[0].eventIds;
  assert.equal(pushes.length, 1);
  const del = () => invoke('prepare', '--action', 'delete', '--id', id, '--scope', 'all');
  const d = await del();
  rows.get(id).version++;
  rows.get(id).operationId = randomUUID();
  await assert.rejects(invoke(...approval(d)), /修改或移除/);
  assert.equal(pushes.length, 1);
  client.conflict = true;
  await assert.rejects(invoke(...approval(await del())), /修改或移除/);
  assert.ok(!rows.get(id).deleted);
});

test('multi-action agent plan honors preferences, alternatives and receipt-only retry', async t => {
  const { invoke, plans, receipts, pushes, client } = fixture(t);
  const plan = ['plan', '--message', '给两个方案', '--date', date];
  const empty = await invoke(...plan, '--no-preferences');
  assert.equal(empty.requestId, undefined);
  assert.equal(plans[0].use_saved_preferences, false);
  client.actions = ['A', 'B', 'C'].map((event, i) => ({
    type: 'create', event: { event, date }, id: null, scope: null, updates: null, effective_date: null,
    draft_id: randomUUID(), choice_group_id: i < 2 ? 'group' : null, option_label: event,
  }));
  const draft = await invoke(...plan);
  assert.equal(plans[1].date, date);
  assert.equal(plans[1].use_saved_preferences, true);
  assert.deepEqual(draft.preferences, ['上午']);
  assert.equal(draft.actions[0].label, 'A');
  await assert.rejects(invoke(...approval(draft)), /select/);
  for (const selection of ['1,2', '2,2', '4', '0']) {
    await assert.rejects(invoke(...approval(draft, '--select', selection)), /候选/);
  }
  assert.equal(pushes.length, 0);
  client.receiptError = true;
  const args = approval(draft, '--select', '2,3');
  const result = await invoke(...args);
  assert.ok(result.saved && result.receiptPending);
  assert.equal(receipts[0].session_id, plans[1].session_id);
  assert.equal(receipts[0].continue_planning, false);
  assert.deepEqual(receipts[0].receipts.map(r => r.status), ['rejected', 'approved', 'approved']);
  assert.equal(receipts[0].receipts[1].event_id, pushes[0].eventId);
  client.receiptError = false;
  await assert.rejects(invoke(...approval(draft, '--select', '1')), /决定/);
  assert.equal((await invoke(...args)).receiptPending, undefined);
  assert.equal(receipts.length, 2);
  assert.deepEqual(pushes.map(c => c.data.event), ['B', 'C']);
  const pending = await invoke(...plan);
  await invoke('discard', '--request-id', pending.requestId);
  assert.ok(receipts[2].receipts.every(r => r.status === 'rejected'));
  assert.equal(pushes.length, 2);
});

test('resuming a partially synced series split does not duplicate either half', async t => {
  const { invoke, client, json, rows, pushes } = fixture(t);
  const draft = await json({ type: 'create', event: { event: title, date, isRecurring: true, recurringType: 'daily' } });
  const [id] = (await invoke(...approval(draft))).results[0].eventIds;
  const split = await invoke('prepare', '--action', 'update', '--scope', 'future', '--on', '2027-02-24', '--id', id, '--title', '新标题');
  client.loseReply = 2;
  await assert.rejects(invoke(...approval(split)), /可能已部分保存/);
  assert.equal(rows.size, 1);
  assert.equal((await invoke(...approval(split))).saved, true);
  assert.equal(pushes.length, 3);
  assert.equal(rows.size, 2);
  const view = await invoke('list', '--from', date, '--to', '2027-02-24');
  assert.deepEqual(view.events.map(e => e.event), [title, '新标题']);
});

test('the default planning day follows the calendar clock even on a UTC server', async t => {
  const { invoke, plans } = fixture(t);
  t.mock.method(Date, 'now', () => Date.parse('2027-02-22T16:01:00Z'));
  const status = await invoke('status');
  assert.equal(status.today, date);
  assert.equal(status.timeZone, 'Asia/Shanghai');
  await invoke('plan', '--message', '今天的日程');
  assert.equal(plans[0].date, date);
});

test('deny ambiguous targets and multiple operations on one event', async t => {
  const { invoke, client, pushes } = fixture(t);
  const [id] = (await invoke(...approval(await invoke(...create)))).results[0].eventIds;
  client.actions = [
    { type: 'update', id, scope: 'all', updates: { event: '新标题' } },
    { type: 'delete', id, scope: 'all' },
  ];
  const d = await invoke('plan', '--date', date, '--message', '试试两项操作');
  await assert.rejects(invoke(...approval(d, '--select', '1,2')), /同一条日程/);
  await assert.rejects(invoke(...create, '--date', date), /参数/);
  assert.equal(pushes.length, 1);
});

test('private login pipe and logout never need a password argument or return a secret', async t => {
  const { invoke, client, file } = fixture(t);
  const d = await invoke(...create);
  const home = path.dirname(path.dirname(file(d)));
  const secret = { email: 'demo@example.test', password: 'fake-test-string' };
  client.login = async login => {
    assert.deepEqual(login, secret);
    return { loggedIn: true };
  };
  client.logout = async () => ({ loggedOut: true });
  await assert.rejects(invoke('login', '--password', secret.password), err => !err.message.includes(secret.password));
  const pipe = () => Readable.from([JSON.stringify(secret)]);
  const login = await runCloud(['login', '--credentials-stdin'], { home, client, input: pipe() });
  assert.deepEqual(login, { loggedIn: true });
  assert.deepEqual(await invoke('logout'), { loggedOut: true });
  assert.equal(fs.existsSync(file(d)), false);
});
