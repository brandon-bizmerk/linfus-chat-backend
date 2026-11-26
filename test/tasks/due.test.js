// Tareas: due / overdue / today / week buckets across timezones, sorting, input normalization, next 8:00.
const test = require('node:test');
const assert = require('node:assert/strict');
const due = require('../../src/features/tasks/due');

const BOG = 'America/Bogota'; // UTC-5, no DST
const MAD = 'Europe/Madrid'; // UTC+1/+2
const TOK = 'Asia/Tokyo'; // UTC+9

test('all-day task: overdue / today depend on the viewer timezone', () => {
  // 2026-10-25 03:00 UTC = 24 oct 22:00 in Bogotá, 25 oct 05:00 in Madrid, 25 oct 12:00 in Tokyo
  const now = Date.UTC(2026, 9, 25, 3, 0);
  const t = { status: 'todo', due_date: '2026-10-24', due_at: null };
  assert.equal(due.bucketOf(t, { now, tz: BOG }), 'today');
  assert.equal(due.bucketOf(t, { now, tz: MAD }), 'overdue');
  assert.equal(due.bucketOf(t, { now, tz: TOK }), 'overdue');
  const t2 = { status: 'todo', due_date: '2026-10-25' };
  assert.equal(due.bucketOf(t2, { now, tz: BOG }), 'week'); // tomorrow for Bogotá
  assert.equal(due.bucketOf(t2, { now, tz: MAD }), 'today');
});

test('timed task: overdue once the instant passed, whatever the timezone', () => {
  const now = Date.UTC(2026, 9, 25, 15, 0);
  const past = { status: 'doing', due_at: now - 60e3, due_date: '2026-10-25' };
  for (const tz of [BOG, MAD, TOK, 'UTC']) assert.equal(due.bucketOf(past, { now, tz }), 'overdue');
  // 23:30 UTC today: still "today" in Bogotá (18:30) and Madrid (00:30 next day -> week!)
  const later = { status: 'todo', due_at: Date.UTC(2026, 9, 25, 23, 30) };
  assert.equal(due.bucketOf(later, { now, tz: BOG }), 'today');
  assert.equal(due.bucketOf(later, { now, tz: MAD }), 'week');
});

test('week vs later vs nodate vs done', () => {
  const now = Date.UTC(2026, 9, 25, 12, 0);
  assert.equal(due.bucketOf({ status: 'todo', due_date: '2026-10-31' }, { now, tz: 'UTC' }), 'week');
  assert.equal(due.bucketOf({ status: 'todo', due_date: '2026-11-01' }, { now, tz: 'UTC' }), 'later');
  assert.equal(due.bucketOf({ status: 'todo' }, { now, tz: 'UTC' }), 'nodate');
  assert.equal(due.bucketOf({ status: 'done', due_date: '2020-01-01' }, { now, tz: 'UTC' }), 'done');
  // view field names work too
  assert.equal(due.bucketOf({ status: 'todo', dueDate: '2026-10-20' }, { now, tz: 'UTC' }), 'overdue');
});

test('normalizeDue interprets date + time in the setter timezone', () => {
  const a = due.normalizeDue({ dueDate: '2026-10-30', dueTime: '15:00' }, BOG);
  assert.equal(a.due_date, '2026-10-30');
  assert.equal(a.due_at, Date.UTC(2026, 9, 30, 20, 0));
  const b = due.normalizeDue({ dueDate: '2026-10-30' }, BOG);
  assert.deepEqual(b, { due_date: '2026-10-30', due_at: null });
  assert.deepEqual(due.normalizeDue({}, BOG), { due_date: null, due_at: null });
  assert.throws(() => due.normalizeDue({ dueDate: '2026-02-30' }), /bad_due/);
  assert.throws(() => due.normalizeDue({ dueDate: '2026-10-30', dueTime: '25:00' }), /bad_due/);
  const c = due.normalizeDue({ dueAt: Date.UTC(2026, 9, 26, 2, 0) }, BOG);
  assert.equal(c.due_date, '2026-10-25'); // 21:00 on the 25th in Bogotá
});

test('compare: priority first, then earliest due, undated last', () => {
  const tz = 'UTC';
  const list = [
    { id: 'a', priority: 'normal', due_date: '2026-10-20', created_at: 1 },
    { id: 'b', priority: 'urgent', due_date: null, created_at: 2 },
    { id: 'c', priority: 'urgent', due_date: '2026-10-28', created_at: 3 },
    { id: 'd', priority: 'low', due_date: '2026-10-01', created_at: 4 },
    { id: 'e', priority: 'normal', due_at: Date.UTC(2026, 9, 19, 10), created_at: 5 },
  ];
  assert.deepEqual(list.sort((x, y) => due.compare(x, y, tz)).map((x) => x.id), ['c', 'b', 'e', 'a', 'd']);
});

test('nextLocalTime: next 8:00 in the person timezone', () => {
  const now = Date.UTC(2026, 9, 25, 12, 0); // 07:00 Bogotá, 13:00 Madrid (CET after DST end on 25 oct), 21:00 Tokyo
  assert.equal(due.nextLocalTime(now, BOG), Date.UTC(2026, 9, 25, 13, 0));
  assert.equal(due.nextLocalTime(now, MAD), Date.UTC(2026, 9, 26, 7, 0));
  assert.equal(due.nextLocalTime(now, TOK), Date.UTC(2026, 9, 25, 23, 0));
});

test('dueLabel in Spanish relative to the viewer day', () => {
  const now = Date.UTC(2026, 9, 25, 12, 0);
  assert.equal(due.dueLabel({ due_date: '2026-10-25' }, { now, tz: 'UTC' }), 'hoy');
  assert.equal(due.dueLabel({ due_date: '2026-10-26' }, { now, tz: 'UTC' }), 'mañana');
  assert.equal(due.dueLabel({ due_date: '2026-10-24' }, { now, tz: 'UTC' }), 'ayer');
  assert.equal(due.dueLabel({ due_at: Date.UTC(2026, 9, 25, 20, 0) }, { now, tz: BOG }), 'hoy 15:00');
  assert.equal(due.dueLabel({ due_date: '2026-12-01' }, { now, tz: 'UTC' }), '1 dic');
  assert.equal(due.dueLabel({}, { now, tz: 'UTC' }), '');
});
