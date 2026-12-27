import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import type { Attendee } from '../lib/types'
import type { AssistantTool, RosterQuery, ToolContext } from '../lib/assistantTools'
// @ts-expect-error TS5097: the Node test runner needs explicit extensions.
import { compileRoutes } from '../../tests/helpers.ts'
// @ts-expect-error TS5097: the Node test runner needs explicit extensions.
import { assistantRequestBody, dashboardTotals, reviewRows } from '../lib/assistant.ts'
// @ts-expect-error TS5097: the Node test runner needs explicit extensions.
import { validTool } from '../lib/assistantTools.ts'

const now = Date.parse('2026-03-01T00:00:00Z')
const iso = (minutes: number) => new Date(now - minutes * 60000).toISOString()
const primary: Attendee = {
  user_id: '1', username: 'PrivateHandle', display_name: 'PrivateName', drinks: ['Tea', 'Tea'],
  extra_people: 2, extras_names: ['Friend'], attendee_number: 5, extras_attendee_numbers: [6, 7],
  payment_enabled: true, payment: { paid: false, proof: { filename: 'private.png', uploaded_at: iso(5), expires_at: iso(-20) } },
  status: 'attending', registration_timestamp: iso(1440),
}
const solo: Attendee = { ...primary, user_id: '2', display_name: 'Ｆriend', extra_people: 0, extras_names: [],
  drinks: ['Beer'], payment: { paid: true, proof: null }, registration_timestamp: iso(1441) }
const waiting: Attendee = { ...primary, user_id: '3', display_name: 'Third', status: 'waitlist', extras_names: [],
  drinks: ['Water'], registration_timestamp: iso(-10) }
const roster = [primary, solo, waiting]
const checks = { '1': { name: 'PrivateName', checked_in_at: iso(15), user_id: '1', event_name: 'Event',
  registration_timestamp: iso(1440) } }
const query: RosterQuery = { name: 'query_roster', roster: 'attending', minGuests: 0, maxGuests: 5, arrival: 'any',
  payment: 'any', names: 'any', registeredMinutes: 0, checkedMinutes: 0, sort: 'roster', groupBy: 'none' }

test('only bounded, coherent requests can invoke reports', () => {
  assert.ok(validTool(query))
  for (const bad of [null, {}, { name: 'delete' }, { ...query, sql: 'x' }, { ...query, arrival: 'never' },
    { ...query, checkedMinutes: 1, arrival: 'pending' }, { ...query, minGuests: 3, maxGuests: 2 },
    { ...query, registeredMinutes: -3 }, { name: 'checkin_analytics', minutes: 0 },
    { name: 'simulate_waitlist', mode: 'set', seats: 3.5 }, { name: 'payment_audit', user_id: '1' }]) {
    assert.equal(validTool(bad), false)
  }
})

test('reports and review actions use the same local records and keep them out of chat history', async t => {
  const output = compileRoutes({ prefix: '.reports-' })
  t.after(() => fs.rmSync(output, { recursive: true, force: true }))
  const { runReport }: typeof import('../lib/assistantReports') =
    await import(pathToFileURL(path.join(output, 'lib/assistantReports.js')).href)
  const run = (tool: AssistantTool, options: Partial<ToolContext> = {}, rows = roster) => {
    assert.ok(validTool(tool))
    return runReport({ tool, now, paymentsEnabled: true, capacity: 5, closedCount: null, starts: iso(-30), ...options },
      rows, checks)
  }
  const paid = run({ ...query, payment: 'paid', arrival: 'pending', maxGuests: 0, groupBy: 'size' })
  assert.deepEqual(paid.lines, [['Registrations', 1], ['People including guests', 1], ['Group size 1', 1]])
  assert.deepEqual(reviewRows(roster, checks, paid.reviews![0]), [solo])
  const draft = run({ ...query, name: 'draft_broadcast', payment: 'review', names: 'missing', minGuests: 2 })
  assert.ok(draft.draft)
  assert.deepEqual(reviewRows(roster, checks, draft.reviews![0]), [primary])
  const unknown = { ...solo, user_id: '4', payment_unavailable: true, payment: null }
  const audit = run({ name: 'payment_audit' }, {}, [...roster, unknown])
  assert.equal(Object.fromEntries(audit.lines)['Proof awaiting review (groups)'], 1)
  assert.equal(Object.fromEntries(audit.lines)['Unknown payment (groups)'], 1)
  const unpaid = run({ ...query, payment: 'unpaid' }, {}, [...roster, unknown])
  assert.deepEqual(reviewRows([...roster, unknown], checks, unpaid.reviews![0]), [primary])
  assert.equal(run({ name: 'payment_audit' }, { paymentsEnabled: false }).lines.length, 0)
  assert.equal(Object.fromEntries(run({ name: 'event_health' }).lines)['Missing guest names (groups)'], 1)
  assert.deepEqual(run({ name: 'drink_summary' }).lines, [['Selections', 3], ['Tea', 2], ['Beer', 1]])
  const dupes = run({ name: 'find_duplicates' })
  assert.deepEqual(reviewRows(roster, checks, dupes.reviews![0]), [primary, solo])
  const arrivals = run({ name: 'checkin_analytics', minutes: 15 })
  assert.equal(Object.fromEntries(arrivals.lines)['People arriving'], 3)
  assert.equal(Object.fromEntries(run({ name: 'checkin_analytics', minutes: 14 }).lines)['People arriving'], 0)
  const insights = run({ name: 'registration_insights', minutes: 1440 })
  assert.equal(Object.fromEntries(insights.lines)['Active signups in last 1d'], 1)
  assert.equal(Object.fromEntries(insights.lines)['Average confirmed group size'], '2.00')
  assert.equal(Object.fromEntries(insights.lines)['First observed full'], 'No record')
  const comparison = run({ name: 'compare_events' }, { history: { previous: { name: 'PrivateEvent', people: 6, checked: 5, waiting: 2 } } })
  assert.deepEqual(comparison.lines[1], ['Checked in', '3 vs 5'])
  const turns = [{ role: 'assistant' as const, content: 'See report', report: comparison, filter: draft.reviews![0] }]
  assert.doesNotMatch(assistantRequestBody('Event', dashboardTotals(roster, checks), turns), /Private|review|proof|private.png/)

  const simulate = (seats: number, context = {}) => run({ name: 'simulate_waitlist', mode: 'add', seats },
    context, [...roster, { ...waiting, user_id: '4', extra_people: 0 }])
  assert.equal(Object.fromEntries(simulate(1).lines)['People promoted'], 0)
  assert.equal(Object.fromEntries(simulate(2).lines)['People promoted'], 3)
  assert.equal(Object.fromEntries(simulate(5, { closedCount: 6 }).lines)['People promoted'], 0)
  assert.equal(Object.fromEntries(simulate(5, { starts: iso(1) }).lines)['People promoted'], 0)
  assert.match(simulate(2, { capacity: null }).note!, /no venue limit/)
  assert.match(run({ name: 'simulate_waitlist', mode: 'set', seats: 4 }).note!, /cannot be reduced/)
})

test('admin route authorizes and validates tools, joins only eligible events, and never sends history upstream', async t => {
  const output = compileRoutes({ prefix: '.report-route-' })
  const env = { ...process.env }
  t.after(() => { process.env = env; fs.rmSync(output, { recursive: true, force: true }) })
  const data = path.join(output, 'data')
  fs.mkdirSync(data)
  const save = (file: string, value: unknown) => fs.writeFileSync(path.join(data, file + '.json'), JSON.stringify(value))
  const event = (event_name: string, day: number) => ({ event_name, event_datetime: '2025-01-0' + day + 'T00:00:00Z' })
  save('events', [event('PrivatePast', 1), { ...event('Hidden', 2), archived: true },
    { ...event('Poll', 3), interest_check: true }, { ...event('Today', 4), closed_attendance_count: 8 }])
  const records = { attendees: [{ ...primary, timestamp: iso(1440) }, { ...solo, timestamp: iso(1441) }], waitlist: [] }
  save('responses', { PrivatePast: records, Today: records, Hidden: records, Poll: records })
  save('checkins', [{ ...checks['1'], event_name: 'PrivatePast' },
    { ...checks['1'], user_id: '2', event_name: 'PrivatePast' }])
  const first = new Date(Date.now() - 86400000 * 2).toISOString()
  const last = new Date(Date.now() - 5000).toISOString()
  save('attendance-history', { Today: [{ at: first, waiting: 3, capacity: 4, confirmed: 3 },
    { at: last, waiting: 1, capacity: 4, confirmed: 4 }] })
  Object.assign(process.env, { ADMIN_KEY: 'staff', BOT_DATA_DIR: data, MOCK_MODE: 'false',
    OFFKAI_ASSISTANT: 'true', OPENAI_API_KEY: 'test' })
  const { POST } = await import(pathToFileURL(path.join(output, 'api/assistant/route.js')).href)
  let tool: unknown = { name: 'registration_insights', minutes: 1440 }
  const payloads: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    payloads.push(String(options.body))
    if (url.endsWith('/decisions')) return Response.json({ answers: [{ type: 'choice', name: 'relevance', choice: 'event' }] })
    const text = JSON.stringify({ answer: 'Report', view: 'none', search: '', tool })
    return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }] })
  })
  const ask = (key = 'staff') => POST(new Request('http://localhost/api/assistant', {
    method: 'POST', headers: { Authorization: 'Bearer ' + key },
    body: JSON.stringify({ event_name: 'Today', totals: dashboardTotals(roster, checks),
      messages: [{ role: 'user', content: 'Registration insights' }] }),
  }))
  assert.equal((await ask('wrong')).status, 401)
  const { context } = await (await ask()).json()
  assert.equal(context.closedCount, 8)
  assert.equal(context.history.returning, 1)
  assert.equal(context.history.previous, undefined)
  assert.deepEqual(context.history.observations, { since: first, firstFull: last, waitlistChange: -2 })
  tool = { name: 'compare_events' }
  const comparison = await (await ask()).json()
  assert.deepEqual(comparison.context.history.previous, { name: 'PrivatePast', people: 4, checked: 3, waiting: 0 })
  tool = { name: 'registration_insights', minutes: 10080 }
  const insufficient = await (await ask()).json()
  assert.equal(insufficient.context.history.observations.waitlistChange, null)
  save('attendance-history', { Today: [{ at: 'invalid', waiting: 2, confirmed: 1 }] })
  assert.equal((await (await ask()).json()).context.history.observations, undefined)
  process.env.MOCK_MODE = 'true'
  assert.equal((await ask()).status, 404)
  process.env.MOCK_MODE = 'false'
  tool = { name: 'remove' }
  assert.equal((await ask()).status, 502)
  assert.doesNotMatch(payloads.join(''), /Private|private.png|Hidden|primary_id/)
  assert.doesNotMatch(JSON.stringify(context), /PrivateName|PrivateHandle|private.png|user_id/)
})
