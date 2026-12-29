'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { createCalendar } = require('../src/cli/cloud-events');

const id = randomUUID();
const date = '2027-01-01';
const day2 = '2027-01-02';
const day3 = '2027-01-03';
const event = {
  event: '学习', date, time: '09:00', reminderAdvanceMinutes: 15, targetDurationMinutes: 60,
};
const series = { ...event, startDate: date, isRecurring: true, recurringType: 'daily' };
const all = { id, scope: 'all' };
const single = { id, scope: 'single', effective_date: day2 };
const row = (data = event, eventId = id) => ({
  eventId, operationId: randomUUID(), version: 7, deleted: false, data: { id: 42, ...data },
});
const calendar = (...events) => createCalendar({ cursor: 12, events });

test('cloud reads and previews never initialize or access desktop storage', () => {
  const blocked = ['mkdirSync', 'readFileSync', 'writeFileSync', 'existsSync'];
  const original = new Map(blocked.map(name => [name, fs[name]]));
  try {
    for (const name of blocked) fs[name] = () => assert.fail('Unexpected desktop storage access: ' + name);
    const c = calendar(row(series));
    c.snapshotForAgent();
    c.list(date);
    c.preview({ type: 'complete', id, effective_date: date });
    c.preview({ type: 'update', ...all, updates: { event: 'A' } });
    c.preview({ type: 'create', event });
    assert.deepEqual(c.list(date).map(item => [item.event, item.isCompleted]), [['学习', false]]);
  } finally {
    for (const [name, fn] of original) fs[name] = fn;
  }
});

test('snapshot and list use cloud UUIDs, apply exceptions and omit deleted and overdue copies', () => {
  const second = randomUUID();
  const c = calendar(
    row({ ...series, _uuid: 'other', _deleted: true, _opId: 'stale',
      occurrenceOverrides: { [day2]: { event: 'Study', time: '08:00' } }, skippedDates: [day3] }),
    row(event, second),
    { ...row(), deleted: true, data: null },
  );
  const snapshot = c.snapshotForAgent();
  assert.deepEqual(snapshot.map(item => item.id), [id, second]);
  assert.equal(snapshot[0]._uuid, undefined);
  snapshot[0].event = 'edited';
  const list = c.list(date, day3);
  assert.deepEqual(list.map(item => item.date), [date, date, day2]);
  assert.equal(list[0].event, '学习');
  assert.ok(list.every(item => !('_uuid' in item) && !('timerRecords' in item)));
  assert.equal(c.list(day2, day3, 'STUDY')[0].time, '08:00');
  assert.equal(c.list(day3).length, 0);
  assert.equal(c.list(date, '2027-01-31').length, 31);
  for (const [start, end] of [[date, '2027-02-01'], [day2, date], ['2027-02-30', '2027-03-03']]) {
    assert.throws(() => c.list(start, end));
  }
});

test('agent planning window is limited to the last 500 live events', () => {
  const rows = Array.from({ length: 501 }, () => row(event, randomUUID()));
  const result = calendar(...rows).snapshotForAgent();
  assert.equal(result.length, 500);
  assert.equal(result[0].id, rows[1].eventId);
});

test('create accepts planner envelopes and prepares version 1 without publishing', () => {
  const c = calendar();
  const input = {
    type: 'create', event: series, id: null, updates: null, draft_id: 'draft-1', scope: null,
    effective_date: null, choice_group_id: 'options', option_label: 'A',
  };
  const { before, after, changes } = c.preview(input);
  assert.equal(before, null);
  assert.equal(changes.length, 1);
  const [change] = changes;
  assert.equal(change.eventId, after.id);
  assert.notEqual(change.eventId, change.operationId);
  assert.match(change.eventId, /^[a-f0-9-]{36}$/);
  assert.match(change.operationId, /^[a-f0-9-]{36}$/);
  assert.equal(change.baseVersion, 0);
  assert.equal(change.version, 1);
  assert.equal(change.op, 'upsert');
  assert.equal(typeof change.data.id, 'number');
  assert.equal(change.data.targetDurationSeconds, 3600);
  assert.equal(change.data.reminderAdvanceMinutes, 15);
  assert.equal(change.data.draft_id, undefined);
  assert.equal(series.targetDurationSeconds, undefined);
  assert.deepEqual(c.list(date), []);
});

test('update takes the version from the envelope, preserving numeric or absent local id and timer history', () => {
  const source = row({ ...event, _version: 90, _baseVersion: 89, targetDurationSeconds: 3600,
    timerRecords: { [date]: { totalSeconds: 150 } } });
  const c = calendar(source);
  const updates = { targetDurationMinutes: 25, event: '阅读', date: day2 };
  const result = c.preview({ type: 'update', ...all, updates });
  const [change] = result.changes;
  assert.equal(change.data.id, 42);
  assert.equal(change.data.targetDurationSeconds, 1500);
  assert.equal(change.eventId, id);
  assert.equal(change.baseVersion, 7);
  assert.equal(change.version, 8);
  assert.notEqual(change.operationId, source.operationId);
  assert.ok(Object.keys(change.data).every(key => !key.startsWith('_')));
  assert.deepEqual(change.data.timerRecords, source.data.timerRecords);
  assert.equal(result.before.date, date);
  assert.equal(result.after.date, day2);
  assert.equal(result.after.event, '阅读');
  assert.equal(c.list(date)[0].targetDurationMinutes, 60);
  delete source.data.id;
  const cleared = calendar(source).preview({ type: 'update', ...all,
    updates: { targetDurationMinutes: null, targetDurationSeconds: 0 } });
  assert.equal('id' in cleared.changes[0].data, false);
  assert.equal('targetDurationMinutes' in cleared.after, false);
  assert.equal('targetDurationSeconds' in cleared.after, false);
});

test('single update and skip only change the requested occurrence', () => {
  const c = calendar(row(series));
  const patch = { time: '08:00', reminderAdvanceMinutes: 5 };
  const updated = c.preview({ type: 'update', ...single, updates: patch });
  assert.equal(updated.before.date, day2);
  assert.equal(updated.after.time, '08:00');
  const [change] = updated.changes;
  assert.equal(change.data.date, date);
  assert.equal(change.data.time, series.time);
  assert.deepEqual(change.data.occurrenceOverrides, { [day2]: patch });
  const skipped = calendar(change).preview({ type: 'delete', ...single });
  assert.equal(skipped.after, null);
  assert.equal(skipped.changes[0].op, 'upsert');
  assert.deepEqual(skipped.changes[0].data.skippedDates, [day2]);
  assert.deepEqual(calendar(...skipped.changes).list(date, day3).map(item => item.date), [date, day3]);
  assert.equal(c.list(day2)[0].time, '09:00');
});

test('a month-end rule skips shorter months and moving the series also moves its start date', () => {
  const monthly = { ...series, recurringType: 'monthly', recurringMonthDays: [31] };
  const c = calendar(row(monthly));
  assert.deepEqual(c.list('2027-02-01', '2027-02-28'), []);
  assert.deepEqual(c.list('2027-03-01', '2027-03-31').map(item => item.date), ['2027-03-31']);
  const moved = c.preview({ type: 'update', ...all, updates: { date: day3 } });
  assert.equal(moved.after.startDate, day3);
  assert.equal(moved.changes[0].data.date, day3);
});

test('split and truncate preserve active boundaries, revision and operation identities', () => {
  const c = calendar(row(series));
  const future = { ...single, scope: 'future' };
  const result = c.preview({ type: 'update', ...future, updates: { time: '08:00' } });
  const [old, next] = result.changes;
  assert.equal(old.eventId, id);
  assert.equal(old.baseVersion, 7);
  assert.equal(old.data.id, 42);
  assert.equal(old.data.activeEndDate, date);
  assert.equal(next.eventId, result.after.id);
  assert.notEqual(next.eventId, id);
  assert.notEqual(old.operationId, next.operationId);
  assert.equal(next.baseVersion, 0);
  assert.equal(next.version, 1);
  assert.equal(next.data.activeStartDate, day2);
  assert.deepEqual(calendar(old, next).list(date, day3).map(item => item.time), ['09:00', '08:00', '08:00']);
  const truncated = c.preview({ type: 'delete', ...future });
  assert.equal(truncated.after.activeEndDate, date);
  assert.equal(truncated.changes[0].op, 'upsert');
  assert.throws(() => calendar(old).preview({ type: 'update', ...all, updates: { date: day2 } }));
  assert.throws(() => calendar(next).preview({ type: 'update', id: next.eventId,
    scope: 'all', updates: { endDate: date } }));
  const deleted = c.preview({ type: 'delete', ...all });
  assert.equal(deleted.after, null);
  assert.equal(deleted.changes[0].op, 'delete');
  assert.equal(deleted.changes[0].baseVersion, 7);
  assert.equal(deleted.changes[0].version, 8);
  assert.equal(deleted.changes[0].data, null);
});

test('complete and reopen persist the source instead of a projected occurrence and never invert repeated requests', () => {
  for (const source of [event, series, { ...event, isDeadline: true, deadlineDate: day3 }, { ...event, isLongTerm: true }]) {
    const c = calendar(row(source));
    const complete = { type: 'complete', id, effective_date: day2 };
    const reopen = { ...complete, type: 'reopen' };
    assert.throws(() => c.preview(reopen));
    const done = c.preview(complete);
    assert.equal(done.after.isCompleted, true);
    assert.equal(done.changes[0].data.date, date);
    assert.equal(done.changes[0].data.id, 42);
    assert.equal(done.changes[0].data.sourceDate, undefined);
    if (source.isRecurring) assert.deepEqual(done.changes[0].data.completedDates, [day2]);
    const current = calendar(...done.changes);
    assert.throws(() => current.preview(complete));
    const undone = current.preview(reopen);
    assert.equal(undone.after.isCompleted, false);
    assert.equal(undone.changes[0].baseVersion, 8);
    assert.equal(c.list(date)[0].isCompleted, false);
  }
});

test('bad actions, metadata injection, invalid schedule or missing targets are rejected', () => {
  const c = calendar(row({ ...series, recurringType: 'weekly', recurringDays: [5] }));
  for (const updates of [
    {}, { _version: 100 }, { id: 4 }, { _uuid: randomUUID() }, { isCompleted: true },
    { targetDurationSeconds: 60 }, { targetDurationMinutes: 5, targetDurationSeconds: 60 },
    { time: '' }, { reminderAdvanceMinutes: 1441 }, { time: '25:00' }, { event: ' ' },
    { recurringDays: [7] }, { recurringDays: [] }, { isLongTerm: true },
    { endDate: '2026-12-31' }, { date: '2027-02-29' }, { note: {} }, { calendar: '' },
  ]) assert.throws(() => c.preview({ type: 'update', ...all, updates }));
  for (const input of [
    { type: 'create', event: { ...event, id } }, { type: 'create', event: { ...event, _baseVersion: 9 } },
    { type: 'delete', id, scope: 'bogus', effective_date: date }, { type: 'delete', id },
    { type: 'delete', ...single }, { type: 'delete', ...all, id: randomUUID() },
    { type: 'update', ...single, effective_date: date, updates: { calendar: '其他' } },
    { type: 'complete', id, effective_date: day2 }, { type: 'reopen', id },
    { type: 'unknown', ...all }, { type: 'delete', ...all, updates: { event: 'X' } },
  ]) assert.throws(() => c.preview(input));
  assert.throws(() => calendar({ ...row(), version: null }));
  assert.throws(() => calendar(row(event, '42')));
  assert.throws(() => calendar(row(), row()));
});

test('a second split stays inside the original segment on either side', () => {
  for (const scope of ['future', 'past']) {
    const c = calendar(row({ ...series, activeStartDate: day2, activeEndDate: '2027-01-05' }));
    const result = c.preview({ type: 'update', id, scope, effective_date: day3, updates: { time: '08:00' } });
    const bound = scope === 'future' ? 'activeEndDate' : 'activeStartDate';
    assert.equal(result.after[bound], scope === 'future' ? '2027-01-05' : day2);
    const list = calendar(...result.changes).list(date, '2027-01-06');
    assert.deepEqual(list.map(e => e.date), [day2, day3, '2027-01-04', '2027-01-05']);
  }
});

test('overdue tasks may be completed today but reopening needs a real occurrence', () => {
  for (const source of [event, { ...event, isDeadline: true, deadlineDate: date }, { ...event, isLongTerm: true }]) {
    const done = calendar(row(source)).preview({ type: 'complete', id, effective_date: day2 });
    assert.throws(() => calendar(...done.changes).preview({ type: 'reopen', id, effective_date: day3 }));
  }
});
