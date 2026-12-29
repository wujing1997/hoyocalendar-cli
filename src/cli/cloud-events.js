'use strict';

const { EventStore } = require('../core/event-store');
const { parseDate, daysBetween } = require('../core/date-utils');
const { proposal } = require('./proposal');

const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const ACTION_FIELDS = [
  'type', 'id', 'event', 'updates', 'scope', 'effective_date',
  'draft_id', 'choice_group_id', 'option_label',
];
const TYPES = ['isDeadline', 'isLongTerm', 'isRecurring'];
const EDITABLE = [
  'event', 'date', 'time', 'location', 'note', 'urgency', 'calendar',
  ...TYPES, 'startDate', 'deadlineDate', 'recurringType', 'recurringDays',
  'recurringMonthDays', 'endDate', 'targetDurationMinutes', 'targetDurationSeconds',
  'reminderAdvanceMinutes',
];
const DISPLAY = [
  ...EDITABLE, 'isCompleted', 'isDeadlineCompleted', 'completedDate',
  'deadlineCompletedDate', 'completedDates', 'activeStartDate', 'activeEndDate',
  'sourceDate', 'hasOccurrenceOverride', 'skippedDates',
];

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function record(obj) {
  return obj && typeof obj === 'object' && !Array.isArray(obj);
}

function checkFields(obj, fields) {
  check(record(obj) && Object.keys(obj).length, '缺少日程或操作字段');
  for (const key of Object.keys(obj)) {
    check(fields.includes(key), '不支持的字段 ' + key);
  }
}

function checkDate(date) {
  check(typeof date === 'string' && parseDate(date), '日期必须是有效的 YYYY-MM-DD');
}

function validateEdit(input, current) {
  checkFields(input, EDITABLE);
  const edit = { ...input };
  const merged = { ...current, ...edit };
  for (const key of ['location', 'note', 'calendar']) {
    if (key in edit) check(typeof edit[key] === 'string', '无效字段 ' + key);
  }
  if ('calendar' in edit) check(edit.calendar.trim(), '日历名称不能为空');
  if ('urgency' in edit) check(['normal', 'high'].includes(edit.urgency), '无效的 urgency');
  for (const key of TYPES) {
    if (key in edit) check(typeof edit[key] === 'boolean', '无效字段 ' + key);
  }
  check(TYPES.filter(key => merged[key]).length <= 1, '日程不能同时属于多种任务类型');
  for (const key of ['date', 'startDate', 'deadlineDate', 'endDate']) {
    if (key in edit && !(key === 'endDate' && edit[key] === null)) checkDate(edit[key]);
  }
  if ('startDate' in edit) {
    check(TYPES.some(key => merged[key]), '普通日程请使用 date');
    check(!('date' in edit) || edit.date === edit.startDate, 'date 与 startDate 不一致');
    edit.date = edit.startDate;
  }
  if (edit.date && TYPES.some(key => merged[key])) edit.startDate = edit.date;
  const date = edit.date || merged.date;
  proposal({ title: merged.event, date, time: merged.time, reminder: merged.reminderAdvanceMinutes });
  if (merged.isDeadline) {
    check(merged.deadlineDate && merged.deadlineDate >= date, '截止日期缺失或早于开始日期');
  } else {
    check(!('deadlineDate' in edit), '只有截止任务支持 deadlineDate');
  }

  if (merged.isRecurring) {
    check(!merged.endDate || merged.endDate >= date, '重复结束日期不能早于开始日期');
    const { recurringType: rule = 'daily' } = merged;
    check(['daily', 'weekly', 'monthly'].includes(rule), '无效的 recurringType');
    for (const [key, type, low, high] of [
      ['recurringDays', 'weekly', 0, 6], ['recurringMonthDays', 'monthly', 1, 31],
    ]) {
      if (key in edit) {
        check(type === rule && Array.isArray(edit[key]) && edit[key].every(
          n => Number.isInteger(n) && n >= low && n <= high,
        ), '无效的 ' + key);
      }
    }
    if (rule === 'weekly') check(merged.recurringDays?.length, '每周重复需要 recurringDays');
  } else {
    for (const key of ['recurringType', 'recurringDays', 'recurringMonthDays', 'endDate']) {
      check(!(key in edit), '只有重复任务支持 ' + key);
    }
  }
  if ('targetDurationMinutes' in edit || 'targetDurationSeconds' in edit) {
    const minutes = edit.targetDurationMinutes;
    check((current && minutes === null) || (Number.isSafeInteger(minutes) && minutes >= (current ? 0 : 1)),
      '无效的 targetDurationMinutes');
    const seconds = minutes * 60;
    check(Number.isSafeInteger(seconds) && (!('targetDurationSeconds' in edit) || edit.targetDurationSeconds === seconds),
      'targetDurationSeconds 与分钟数不一致');
    edit.targetDurationSeconds = seconds;
  }
  return edit;
}

function display(event) {
  if (!event) return null;
  const out = { id: event._uuid };
  for (const key of DISPLAY) {
    if (key in event) out[key] = event[key];
  }
  return structuredClone(out);
}

// The desktop constructor initializes files. Only borrow its event semantics.
// Each preview gets its own copy, including for the mutating toggleComplete.
function memoryStore(events = []) {
  const store = Object.create(EventStore.prototype);
  store.events = events;
  store.idCounter = 0;
  store.loadAllEvents = store.loadEvents = () => structuredClone(store.events);
  store.saveEvents = next => { store.events = next; return true; };
  // The CLI doesn't display progress. Avoid replaying the entire series per day.
  store.calculateRecurringProgress = () => undefined;
  // A second split must stay inside the segment selected by the user.
  const split = store.splitReplacement;
  store.splitReplacement = function (source, updates, scope, date, now) {
    const next = split.call(this, source, updates, scope, date, now);
    const bound = scope === 'future' ? 'activeEndDate' : 'activeStartDate';
    if (next && source[bound]) next[bound] = source[bound];
    return next;
  };
  return store;
}

function createCalendar(snapshot) {
  check(Array.isArray(snapshot?.events), '无效的云日程快照');
  const store = memoryStore();
  const original = new Map();
  for (const row of snapshot.events) {
    if (row?.deleted) continue;
    check(typeof row?.eventId === 'string' && UUID.test(row.eventId) && !original.has(row.eventId)
      && Number.isSafeInteger(row.version) && row.version > 0 && record(row.data), '无效的云日程记录');
    const data = store.sanitizeForSync(row.data);
    original.set(row.eventId, data.id);
    // Work with UUIDs even if two devices assigned the same local numeric ID.
    const event = store.normalizeEvent({ ...data, id: row.eventId });
    store.events.push(store.applyRemoteMeta(event, row));
  }

  function toChange({ event, op }) {
    const data = op === 'delete' ? null : store.sanitizeForSync(event);
    if (data && original.has(event._uuid)) {
      const localId = original.get(event._uuid);
      if (localId === undefined) delete data.id;
      else data.id = localId;
    }
    return {
      eventId: event._uuid, operationId: event._opId, op,
      version: event._version, baseVersion: event._baseVersion || 0, data,
    };
  }

  function list(from, to = from, query = '') {
    checkDate(from);
    checkDate(to);
    check(from <= to && daysBetween(parseDate(from), parseDate(to)) < 31, '查询范围应为 1 至 31 天');
    check(typeof query === 'string', '搜索内容应为文本');
    const text = query.trim().toLowerCase();
    return Object.values(store.getEventsBetween(from, to)).flat()
      .filter(item => !text || [item.event, item.location, item.note, item.calendar]
        .some(field => field.toLowerCase().includes(text)))
      .map(display);
  }

  function preview(input) {
    checkFields(input, ACTION_FIELDS);
    const action = structuredClone(input);
    const { type, id, scope, effective_date: date } = action;
    const toggle = type === 'complete' || type === 'reopen';
    check(toggle || ['create', 'update', 'delete'].includes(type), '无效的日程操作');
    check(type === 'create' || action.event == null, '仅创建操作可提供 event');
    check(type === 'update' || action.updates == null, '仅更新操作可提供 updates');
    const source = store.events.find(item => item.id === id);
    if (type === 'create') {
      check(id == null && scope == null && date == null, '创建操作不接受 id、scope、effective_date');
      action.event = validateEdit(action.event);
    } else {
      check(source, '找不到对应的云日程');
      if (date != null || scope !== 'all') checkDate(date);
      if (toggle) {
        check(scope == null, '完成与重新打开不接受 scope');
      } else {
        check(['future', 'past', 'all', 'single'].includes(scope), '请明确指定有效的 scope');
      }
      if (type === 'update') {
        action.updates = validateEdit(action.updates, scope === 'single' ? store.occurrenceView(source, date) : source);
      }
    }

    const work = memoryStore(store.events);
    const occurrence = toggle || scope === 'single';
    const before = occurrence
      ? (work.isSkippedOn(source, date) ? null : work.instanceForDate(source, date))
      : source;
    if (toggle) {
      check(work.eventsForDate([source], date, true).length, '指定日期没有该任务');
      const done = source.isDeadline ? source.isDeadlineCompleted
        : source.isRecurring ? source.completedDates.includes(date) : source.isCompleted;
      check(done !== (type === 'complete'), done ? '该任务已完成' : '该任务尚未完成');
      const after = work.toggleComplete(id, date);
      check(after, '无法修改完成状态');
      const event = work.events.find(item => item.id === id);
      return { before: display(before), after: display(after), changes: [toChange({ event, op: 'upsert' })] };
    }

    const [result] = work.applyActions([action]);
    check(result?.success, result?.error || '操作无法应用到该日程');
    let after = result.event;
    if (type === 'update') {
      check(!after.activeEndDate || after.date <= after.activeEndDate, '修改后的日期超出任务有效范围');
      if (after.activeStartDate) {
        const end = after.isRecurring ? after.endDate : after.isDeadline || after.isLongTerm ? null : after.date;
        check(!end || end >= after.activeStartDate, '修改后的日期超出任务有效范围');
      }
    }
    if (type === 'delete' && !result.truncated) after = null;
    else if (occurrence) after = work.instanceForDate(after, date);
    return { before: display(before), after: display(after), changes: result.syncChanges.map(toChange) };
  }

  return { snapshotForAgent: () => store.snapshotForAgent(500), list, preview };
}

module.exports = { createCalendar };
