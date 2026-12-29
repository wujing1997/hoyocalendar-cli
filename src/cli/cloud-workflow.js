'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createCalendar } = require('./cloud-events');

const SNAPSHOT = '/api/v1/sync/snapshot';
const PLAN = '/api/v1/agent/plan';
const PUSH = '/api/v1/sync/push';
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const TTL = 24 * 60 * 60 * 1000;

function draftFile(dir, id) {
  if (!UUID.test(id || '')) throw new Error('请使用草案返回的 --request-id。');
  return path.join(dir, 'draft-' + id + '.json');
}

function save(dir, draft) {
  const file = draftFile(dir, draft.requestId);
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(draft), { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function cleanup(dir, all = false) {
  for (const name of fs.readdirSync(dir)) {
    if (!/^draft-[0-9a-f-]{36}\.json(?:\.[0-9a-f-]{36}\.tmp)?$/.test(name)) continue;
    const file = path.join(dir, name);
    if (all || fs.statSync(file).mtimeMs + TTL < Date.now()) fs.unlinkSync(file);
  }
}

function read(dir, requestId, userId) {
  const file = draftFile(dir, requestId);
  let draft;
  try { draft = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { throw new Error('找不到该草案或草案已失效。请先核对云端，避免重复写入。'); }
  if (requestId !== draft.requestId || userId !== draft.userId) throw new Error('草案与当前账号不符。');
  if (Date.now() >= draft.expiresAt) throw new Error('草案已过期。请重新核对云端。');
  return draft;
}

function select(items, value) {
  if (value === undefined && items.length === 1) return [1];
  if (!/^[1-9]\d*(,[1-9]\d*)*$/.test(value || '')) throw new Error('请用 --select 指明获准的候选编号，如 1,3。');
  const indices = value.split(',').map(Number).sort((a, b) => a - b);
  if (new Set(indices).size !== indices.length || indices.some(i => i > items.length)) {
    throw new Error('候选编号重复或越界。');
  }
  const groups = new Set();
  const ids = new Set();
  for (const index of indices) {
    const { group, changes } = items[index - 1];
    if (group && groups.has(group)) throw new Error('同一组候选只能批准一项。');
    if (group) groups.add(group);
    for (const change of changes) {
      if (ids.has(change.eventId)) throw new Error('同一条日程有多项改动，请合并或逐项重新预览。');
      ids.add(change.eventId);
    }
  }
  return indices;
}

function previewItem(calendar, action, index, fromAgent) {
  if (!action || typeof action !== 'object' || Array.isArray(action)) throw new Error('无效日程操作。');
  // Pydantic includes nullable fields irrelevant to a particular tool.
  const fields = Object.fromEntries(Object.entries(action).filter(([, v]) => v != null));
  if (fromAgent && !['create', 'update', 'delete'].includes(fields.type)) throw new Error('不支持的助手操作。');
  const { before, after, changes } = calendar.preview(fields);
  if (!changes?.length) throw new Error('未生成可同步的操作。');
  const group = fromAgent ? fields.choice_group_id : undefined;
  return {
    group,
    draftId: fromAgent ? fields.draft_id : undefined,
    changes,
    preview: {
      index: index + 1, type: fields.type, scope: fields.scope, on: fields.effective_date,
      group, label: fromAgent ? fields.option_label : undefined, before, after,
    },
  };
}

async function prepare({ client, dir, userId, cmd, args }, calendar) {
  const sessionId = randomUUID();
  const fromAgent = cmd === 'plan';
  let plan;
  if (fromAgent) {
    plan = await client.request(PLAN, {
      message: args.message, date: args.date, session_id: sessionId, continue_planning: true,
      use_saved_preferences: !args['no-preferences'], snapshot: calendar.snapshotForAgent(),
    });
    if (!plan?.configured || !Array.isArray(plan.actions) || !UUID.test(plan.plan_id)) {
      throw new Error('云端日程助手不可用，请改用 cloud list 和 cloud prepare。');
    }
  }
  const actions = fromAgent ? plan.actions : [args.operation];
  const info = { mode: 'cloud', saved: false, message: plan?.message, preferences: plan?.preferenceLabels };
  if (!actions.length) return { ...info, actions: [] };
  if (actions.length > 50) throw new Error('请拆分为不超过 50 项的日程请求。');
  const items = actions.map((action, index) => previewItem(calendar, action, index, fromAgent));
  const requestId = randomUUID();
  const expiresAt = Date.now() + TTL;
  save(dir, { userId, requestId, expiresAt, sessionId, planId: plan?.plan_id, items });
  return { ...info, requestId, expiresAt: new Date(expiresAt).toISOString(), actions: items.map(i => i.preview) };
}

function conflict() {
  return new Error('日程已被修改或移除。已停止剩余操作，请重新查询并确认，不能覆盖新版。');
}

function checkSnapshot(rows, selected) {
  for (const { changes } of selected) {
    for (const change of changes) {
      const row = rows.get(change.eventId);
      if (row && row.operationId === change.operationId) {
        if (Boolean(row.deleted) !== (change.op === 'delete')) throw conflict();
        continue; // The server may already have committed a request whose reply was lost.
      }
      if (change.baseVersion === 0 ? row : (!row || row.deleted || row.version !== change.baseVersion)) {
        throw conflict();
      }
    }
  }
}

async function pushOne(client, change) {
  const result = await client.request(PUSH, { changes: [change] });
  const row = result?.results?.[0];
  if (row?.status === 'conflict') throw conflict();
  if (result?.results?.length !== 1 || row?.eventId !== change.eventId ||
      !['applied', 'idempotent'].includes(row.status) || Boolean(row.deleted) !== (change.op === 'delete')) {
    throw new Error('未收到有效的同步回执。');
  }
}

// A receipt can fail after the calendar write succeeded. Never turn that
// into a second creation or imply that a failed receipt rolled back the sync.
async function finish(client, dir, draft) {
  if (draft.receipts?.length) {
    try {
      await client.request(PLAN, { session_id: draft.sessionId, receipts: draft.receipts, continue_planning: false });
      delete draft.receipts;
      save(dir, draft);
    } catch {
      return { ...draft.result, receiptPending: true };
    }
  }
  return draft.result;
}

async function decide({ client, dir, userId, cmd, args }) {
  const draft = read(dir, args['request-id'], userId);
  const discard = cmd === 'discard';
  const indices = discard ? [] : select(draft.items, args.select);
  if (draft.indices && String(draft.indices) !== String(indices)) {
    throw new Error('此请求已经有决定，不能更改批准范围。');
  }
  if (draft.result) return finish(client, dir, draft);
  const selected = indices.map(i => draft.items[i - 1]);
  if (!discard) {
    const snapshot = await client.request(SNAPSHOT);
    const rows = new Map(snapshot.events.map(row => [row.eventId, row]));
    let completed = 0;
    try {
      checkSnapshot(rows, selected);
      draft.indices = indices;
      save(dir, draft);
      // The existing API allows per-change conflicts. Send the checked source
      // first, then its split replacement. Retry using the exact same op IDs.
      for (const { changes } of selected) {
        for (const change of changes) {
          if (rows.get(change.eventId)?.operationId !== change.operationId) await pushOne(client, change);
          completed++;
        }
      }
    } catch (error) {
      throw new Error(error.message + ' 本次已核实 ' + completed + ' 项同步变更。可能已部分保存，核对前勿重新创建。重试沿用 ' + draft.requestId);
    }
  }
  const items = draft.items;
  draft.indices = indices;
  draft.result = {
    mode: 'cloud', requestId: draft.requestId, saved: !discard, discarded: discard,
    results: selected.map(({ preview, changes }) => ({
      index: preview.index, type: preview.type, eventIds: changes.map(c => c.eventId),
    })),
  };
  draft.receipts = items.flatMap((item, i) => {
    if (!draft.planId || !item.draftId) return [];
    const approved = indices.includes(i + 1);
    return [{
      plan_id: draft.planId, draft_id: item.draftId, status: approved ? 'approved' : 'rejected',
      event_id: approved ? item.changes.at(-1).eventId : null,
    }];
  });
  // Retain only enough information to validate a retry. Drop event content.
  draft.items = items.map(({ group, changes }) => ({
    group, changes: changes.map(({ eventId }) => ({ eventId })),
  }));
  save(dir, draft);
  return finish(client, dir, draft);
}

async function runCalendar(context) {
  const { cmd, args, client } = context;
  if (cmd === 'apply' || cmd === 'discard') return decide(context);
  const calendar = createCalendar(await client.request(SNAPSHOT));
  if (cmd === 'list') {
    if (!args.from) throw new Error('请提供 --from YYYY-MM-DD。');
    return { mode: 'cloud', events: calendar.list(args.from, args.to, args.query) };
  }
  return prepare(context, calendar);
}

module.exports = { runCalendar, cleanup };
