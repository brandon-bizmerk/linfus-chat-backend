// Unit tests: reminder time parser (es/en) and timezone helpers.
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseWhen, nextOccurrence, cleanRecurrence } = require('../../src/features/notifications/timeparse');
const tz = require('../../src/features/notifications/tz');

const TZ = 'America/Bogota'; // UTC-5, no DST
const NOW = Date.parse('2026-09-23T10:00:00-05:00'); // miércoles 23 sep 2026, 10:00
const at = (iso) => Date.parse(iso);
const p = (s) => parseWhen(s, { now: NOW, tz: TZ });

test('relative times (es/en)', () => {
  assert.equal(p('llamar a Juan en 20 minutos').at, NOW + 20 * 60e3);
  assert.equal(p('llamar a Juan en 20 minutos').what, 'llamar a Juan');
  assert.equal(p('en 2 horas revisar el informe').at, NOW + 2 * 3600e3);
  assert.equal(p('en media hora salir').at, NOW + 30 * 60e3);
  assert.equal(p('dentro de dos días pagar').at, NOW + 2 * 86400e3);
  assert.equal(p('to call John in 5 minutes').what, 'call John');
  assert.equal(p('in an hour stretch').at, NOW + 3600e3);
});

test('clock times and days', () => {
  assert.equal(p('que revise el informe a las 3pm').at, at('2026-09-23T15:00:00-05:00'));
  assert.equal(p('que revise el informe a las 3pm').what, 'revise el informe');
  assert.equal(p('revisar mañana a las 9').at, at('2026-09-24T09:00:00-05:00'));
  assert.equal(p('reunión el viernes a las 14:30').at, at('2026-09-25T14:30:00-05:00'));
  assert.equal(p('a las 8 desayuno').at, at('2026-09-24T08:00:00-05:00'), 'past clock today -> tomorrow');
  assert.equal(p('a las 3 de la tarde cafe').at, at('2026-09-23T15:00:00-05:00'));
  assert.equal(p('submit report tomorrow at 9am').at, at('2026-09-24T09:00:00-05:00'));
  assert.equal(p('on friday at 2pm demo').at, at('2026-09-25T14:00:00-05:00'));
  assert.equal(p('llamar a mamá esta noche').at, at('2026-09-23T20:00:00-05:00'));
  assert.equal(p('la próxima semana revisar contrato').at, at('2026-09-28T09:00:00-05:00'));
  assert.equal(p('el 25 de diciembre comprar regalos').at, at('2026-12-25T09:00:00-05:00'));
  assert.equal(p('el 5/10 cita médica').at, at('2026-10-05T09:00:00-05:00'));
  assert.equal(p('el miércoles').at, at('2026-09-30T09:00:00-05:00'), 'today at 9 already passed -> next week');
  assert.equal(p('al mediodía almorzar').at, at('2026-09-23T12:00:00-05:00'));
});

test('recurring reminders', () => {
  const r1 = p('stand-up cada lunes a las 9am');
  assert.deepEqual(r1.recurrence, { freq: 'weekly', days: [1], h: 9, mi: 0 });
  assert.equal(r1.at, at('2026-09-28T09:00:00-05:00'));
  assert.equal(r1.what, 'stand-up');
  assert.deepEqual(p('every monday and wednesday at 10am standup').recurrence.days, [1, 3]);
  assert.deepEqual(p('backup todos los días laborables a las 6 de la tarde').recurrence, { freq: 'weekly', days: [1, 2, 3, 4, 5], h: 18, mi: 0 });
  assert.equal(p('cada día a las 8 tomar agua').recurrence.freq, 'daily');
  assert.deepEqual(p('pagar arriendo cada mes el día 1').recurrence, { freq: 'monthly', dom: 1, h: 9, mi: 0 });
  assert.equal(p('pagar arriendo cada mes el día 1').at, at('2026-10-01T09:00:00-05:00'));
});

test('quoted text and errors', () => {
  const q = p('"llamar a Ana a las 5" mañana');
  assert.equal(q.what, 'llamar a Ana a las 5');
  assert.equal(q.at, at('2026-09-24T09:00:00-05:00'));
  assert.equal(p('nada de tiempo aquí').error, 'no_time');
  assert.equal(p('hoy a las 9 algo').error, 'past');
  assert.equal(p('el 31/02 algo').error, 'bad_time');
});

test('nextOccurrence, cleanRecurrence and tz helpers', () => {
  assert.equal(nextOccurrence({ freq: 'daily', h: 10, mi: 0 }, NOW, TZ), at('2026-09-24T10:00:00-05:00'));
  assert.equal(nextOccurrence({ freq: 'monthly', dom: 31, h: 9, mi: 0 }, at('2026-09-01T00:00:00-05:00'), TZ), at('2026-09-30T09:00:00-05:00'), 'clamped to month end');
  assert.equal(cleanRecurrence({ freq: 'weekly', days: [9] }), null);
  assert.deepEqual(cleanRecurrence({ freq: 'weekly', days: [5, 1, 1], h: 7, mi: 5 }), { freq: 'weekly', days: [1, 5], h: 7, mi: 5 });
  // DST zone round-trip
  const t = tz.toUtc({ y: 2026, mo: 3, d: 8, h: 12, mi: 0 }, 'America/New_York');
  const back = tz.parts(t, 'America/New_York');
  assert.deepEqual([back.y, back.mo, back.d, back.h, back.mi], [2026, 3, 8, 12, 0]);
  assert.equal(tz.validTz('Europe/Madrid'), true);
  assert.equal(tz.validTz('../etc/passwd'), false);
});
