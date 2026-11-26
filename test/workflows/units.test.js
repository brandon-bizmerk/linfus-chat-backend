// Workflow Builder building blocks: schedule math, SSRF guard, schema normalization / publish checks / compilation.
const test = require('node:test');
const assert = require('node:assert/strict');
const { nextOccurrence, zonedToUtc } = require('../../src/features/workflows/schedule');
const safeHttp = require('../../src/features/workflows/safe-http');
const schema = require('../../src/features/workflows/schema');

const utc = (s) => Date.parse(s);

test('schedule: once / daily / weekdays / weekly / monthly in a time zone', () => {
  const base = { date: '2026-09-23', time: '09:00', tz: 'America/Bogota' }; // Bogotá = UTC-5, Wed
  assert.equal(zonedToUtc(2026, 8, 23, 9, 0, 'America/Bogota'), utc('2026-09-23T14:00:00Z'));
  assert.equal(nextOccurrence({ ...base, frequency: 'once' }, utc('2026-09-23T13:00:00Z')), utc('2026-09-23T14:00:00Z'));
  assert.equal(nextOccurrence({ ...base, frequency: 'once' }, utc('2026-09-23T15:00:00Z')), null, 'once in the past never fires');
  assert.equal(nextOccurrence({ ...base, frequency: 'daily' }, utc('2026-09-23T15:00:00Z')), utc('2026-09-24T14:00:00Z'));
  // Friday 2026-09-25 after 9:00 -> next weekday is Monday 28
  assert.equal(nextOccurrence({ ...base, frequency: 'weekdays' }, utc('2026-09-25T15:00:00Z')), utc('2026-09-28T14:00:00Z'));
  assert.equal(nextOccurrence({ ...base, frequency: 'weekly' }, utc('2026-09-23T15:00:00Z')), utc('2026-09-30T14:00:00Z'));
  // monthly on the 31st clamps to the end of shorter months
  const m = { date: '2026-01-31', time: '08:30', tz: 'UTC', frequency: 'monthly' };
  assert.equal(nextOccurrence(m, utc('2026-02-01T00:00:00Z')), utc('2026-02-28T08:30:00Z'));
  assert.equal(nextOccurrence(m, utc('2026-03-01T00:00:00Z')), utc('2026-03-31T08:30:00Z'));
  // DST zone keeps the wall-clock time (Madrid: 09:00 CEST = 07:00Z; after the change 09:00 CET = 08:00Z)
  const md = { date: '2026-10-23', time: '09:00', tz: 'Europe/Madrid', frequency: 'daily' };
  assert.equal(nextOccurrence(md, utc('2026-10-23T00:00:00Z')), utc('2026-10-23T07:00:00Z'));
  assert.equal(nextOccurrence(md, utc('2026-10-26T00:00:00Z')), utc('2026-10-26T08:00:00Z'));
  assert.equal(nextOccurrence({ ...base, tz: 'Nope/Zone', frequency: 'daily' }), null);
  assert.equal(nextOccurrence({ ...base, date: 'mañana', frequency: 'daily' }), null);
});

test('SSRF guard blocks internal addresses', async () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.10', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fe80::1', 'fc00::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '224.0.0.1']) {
    assert.equal(safeHttp.isPublicIp(ip), false, ip);
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) assert.equal(safeHttp.isPublicIp(ip), true, ip);
  const blocked = ['http://127.0.0.1:3000/api/state', 'http://localhost/', 'http://[::1]/', 'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.5/', 'http://0x7f000001/', 'http://2130706433/', 'http://foo.localhost/', 'http://printer.local/'];
  for (const url of blocked) {
    await assert.rejects(() => safeHttp.request({ url, method: 'GET' }), (e) => e instanceof safeHttp.RequestError, url);
  }
  await assert.rejects(safeHttp.request({ url: 'file:///etc/passwd' }), /Solo se permiten/);
  await assert.rejects(safeHttp.request({ url: 'ftp://example.com/' }), /Solo se permiten/);
  await assert.rejects(safeHttp.request({ url: 'http://user:pass@example.com/' }), /usuario ni contraseña/);
});

test('schema: normalization drops junk, caps sizes, rejects nested conditions', () => {
  const steps = schema.normSteps([
    { type: 'message', target: 'channel', channel: 'cnv_abc', text: 'hola', evil: 'x' },
    { type: 'nope' },
    { type: 'message', target: 'channel', channel: 'javascript:alert(1)', text: 'x' },
    { type: 'condition', left: '{{trigger.user}}', op: 'equals', right: 'x', then: [{ type: 'condition' }, { type: 'wait', amount: 99999, unit: 'years' }] },
    { type: 'form', title: 'F', fields: Array.from({ length: 40 }, (_, i) => ({ label: `P${i}`, type: i % 2 ? 'select' : 'weird', options: ['a', 'a', 'b'] })) },
  ]);
  assert.equal(steps.length, 4);
  assert.equal(steps[0].evil, undefined);
  assert.equal(steps[1].channel, '', 'invalid channel refs are dropped');
  assert.equal(steps[2].then.length, 1, 'nested condition removed');
  assert.deepEqual([steps[2].then[0].amount, steps[2].then[0].unit], [365, 'minutes']);
  assert.equal(steps[3].fields.length, schema.MAX_FIELDS);
  assert.equal(steps[3].fields[0].type, 'text');
  assert.deepEqual(steps[3].fields[1].options, ['a', 'b']);
  const many = schema.normSteps(Array.from({ length: 60 }, () => ({ type: 'wait' })));
  assert.equal(many.length, schema.MAX_STEPS);
});

test('schema: publish problems and variable catalog', () => {
  const trigger = schema.normTrigger({ type: 'schedule', date: '2026-10-01', time: '10:00', tz: 'America/Bogota', frequency: 'weekly' });
  const steps = schema.normSteps([{ type: 'form', title: 'X', fields: [{ label: 'a' }] }, { type: 'message', target: 'actor', text: 'hola' }]);
  const p = schema.problems({ name: 'W', trigger, steps });
  assert.ok(p.some((x) => /formularios necesitan/.test(x)));
  assert.ok(p.some((x) => /no tiene una persona/.test(x)));
  const t2 = schema.normTrigger({ type: 'shortcut', channelId: 'cnv_a1' });
  const s2 = schema.normSteps([
    { id: 's_form1', type: 'form', title: 'Solicitud', fields: [{ id: 'f_name1', label: 'Nombre', required: true }] },
    { id: 's_msg01', type: 'message', target: 'channel', channel: '{{trigger.channel}}', text: 'Hola {{s_form1.f_name1}} {{s_zzzz.f_x}}' },
  ]);
  const p2 = schema.problems({ name: 'W', trigger: t2, steps: s2 });
  assert.deepEqual(p2, ['Paso 2: usa una variable que ya no existe ({{s_zzzz.f_x}})']);
  const vars = schema.variables(t2, s2, 's_msg01').map((v) => v.key);
  assert.ok(vars.includes('trigger.user') && vars.includes('s_form1.f_name1') && vars.includes('s_form1.submitter'));
  assert.ok(!vars.includes('s_msg01.message_link'), 'a step cannot use its own outputs');
  const p3 = schema.problems({ name: 'L', trigger: t2, steps: schema.normSteps([{ type: 'list_item', listId: 'lst_1', values: [] }]) });
  assert.ok(p3.some((x) => /listas no están disponibles/.test(x)));
});

test('schema: condition compiles to jumps', () => {
  const steps = schema.normSteps([
    { id: 's_a001', type: 'wait' },
    { id: 's_c001', type: 'condition', left: '{{trigger.user}}', op: 'is_not_empty', then: [{ id: 's_t001', type: 'wait' }, { id: 's_t002', type: 'wait' }], else: [{ id: 's_e001', type: 'wait' }] },
    { id: 's_z001', type: 'wait' },
  ]);
  const ops = schema.compile(steps);
  assert.deepEqual(ops.map((o) => o.kind), ['step', 'cond', 'step', 'step', 'jump', 'step', 'step']);
  assert.equal(ops[1].elseTo, 5);
  assert.equal(ops[4].to, 6);
  const noElse = schema.compile(schema.normSteps([{ id: 's_c002', type: 'condition', left: '{{trigger.user}}', op: 'is_empty', then: [{ type: 'wait' }] }, { type: 'wait' }]));
  assert.deepEqual(noElse.map((o) => o.kind), ['cond', 'step', 'step']);
  assert.equal(noElse[0].elseTo, 2);
});
