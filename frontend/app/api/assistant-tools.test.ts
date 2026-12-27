import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import type { Attendee, CheckinRecord } from '../lib/types'
import type { AssistantTool, RosterQuery, ToolContext } from '../lib/assistantTools'
// @ts-expect-error TS5097: the Node test runner needs explicit extensions.
import { compileRoutes } from '../../tests/helpers.ts'
// @ts-expect-error TS5097: the Node test runner needs explicit extensions.
import { assistantRequestBody, dashboardTotals, reviewRows } from '../lib/assistant.ts'
// @ts-expect-error TS5097: the Node test runner needs explicit extensions.
import { toolSchema, validTool } from '../lib/assistantTools.ts'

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

test('payment filters are restricted to confirmed groups for searches and draft audiences', () => {
  for (const name of ['query_roster', 'draft_broadcast']) {
    for (const roster of ['waitlist', 'both']) {
      assert.ok(validTool({ ...query, name, roster }))
      for (const payment of ['paid', 'unpaid', 'review', 'no_proof', 'needs_method', 'unknown']) {
        assert.equal(validTool({ ...query, name, roster, payment }), false)
        assert.ok(validTool({ ...query, name, payment }))
      }
    }
  }
})

test('structured output ranges match runtime validation for report windows and seat changes', () => {
  type Field = { enum?: string[]; minimum?: number; maximum?: number }
  const variants: { type: string; properties?: Record<string, Field> }[] = toolSchema.anyOf
  const accepts = (input: Record<string, string | number>) => variants.some(({ properties }) =>
    properties && Object.entries(input).every(([key, value]) => {
      const rule = properties[key]
      if (typeof value === 'string') return rule?.enum?.includes(value)
      return rule && value >= rule.minimum! && value <= rule.maximum!
    }))
  for (const name of ['registration_insights', 'checkin_analytics']) {
    for (const minutes of [0, 1, 525600, 525601]) {
      const request = { name, minutes }
      assert.equal(accepts(request), minutes > 0 && minutes <= 525600)
      assert.equal(validTool(request), accepts(request))
    }
  }
  for (const mode of ['current', 'add', 'set']) {
    for (const seats of [0, 1, 5, 1000000, 1000001]) {
      const request = { name: 'simulate_waitlist', mode, seats }
      assert.equal(accepts(request), mode === 'current' ? seats === 0 : seats > 0 && seats <= 1000000)
      assert.equal(validTool(request), accepts(request))
    }
  }
  assert.ok(accepts(query))
  assert.equal(accepts({ ...query, roster: 'both', payment: 'unpaid' }), false)
  assert.equal(accepts({ ...query, name: 'draft_broadcast', roster: 'waitlist', payment: 'no_proof' }), false)
})

test('a dashboard refresh during a request updates both the roster and arrivals used by the panel', async t => {
  const output = compileRoutes({ prefix: '.assistant-panel-' })
  t.after(() => fs.rmSync(output, { recursive: true, force: true }))
  // Preserve hook state across renders while the assistant response is deferred.
  fs.writeFileSync(path.join(output, 'react.js'), `
    const slots = []
    let i
    export function begin() { i = 0 }
    export function useState(initial) {
      const key = i++
      if (!(key in slots)) slots[key] = initial
      return [slots[key], value => slots[key] = value]
    }
    export function useRef(initial) { return slots[i++] ??= { current: initial } }
    export function useEffect(effect) { effect() }
    export const useLayoutEffect = useEffect
  `)
  const code = ts.transpileModule(fs.readFileSync('app/components/admin/AdminAssistant.tsx', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText.replaceAll("from 'react'", "from './react.js'").replace(/'\.\.\/\.\.\/lib\/(\w+)'/g, "'./lib/$1.js'")
  fs.writeFileSync(path.join(output, 'panel.js'), code)
  const { begin } = await import(pathToFileURL(path.join(output, 'react.js')).href)
  const { AdminAssistant } = await import(pathToFileURL(path.join(output, 'panel.js')).href)
  function render(attendees: Attendee[], checkins: Record<string, CheckinRecord>) {
    begin()
    return AdminAssistant({ adminKey: 'staff', eventName: 'Event', attendees, checkins, onReview() {} })
  }
  type Element = { type: string; props: { children: unknown; onClick: () => Promise<void> } }
  function elements(node: unknown, tag: string): Element[] {
    if (Array.isArray(node)) return node.flatMap(child => elements(child, tag))
    if (!node || typeof node !== 'object' || !('props' in node)) return []
    const element = node as Element
    return element.type === tag ? [element] : elements(element.props.children, tag)
  }
  let respond!: (response: Response) => void
  t.mock.method(globalThis, 'fetch', () => new Promise<Response>(resolve => { respond = resolve }))
  const starter = elements(render([solo], {}), 'button').find(b => b.props.children === 'How fast are people checking in?')
  assert.ok(starter)
  const pending = starter.props.onClick()
  render(roster, checks)
  respond(Response.json({ answer: 'Arrivals', context: { tool: { name: 'checkin_analytics', minutes: 15 }, now } }))
  await pending
  const tree = render(roster, checks)
  const values = elements(tree, 'dd')
  const lines = new Map(elements(tree, 'dt').map((label, i) => [label.props.children, values[i].props.children]))
  assert.equal(lines.get('People arriving'), 3)
  assert.equal(lines.get('Still expected'), 1)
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
  const mixed = run({ ...query, roster: 'both', groupBy: 'payment' }, {},
    [solo, { ...waiting, payment: { paid: false, proof: null } }])
  assert.deepEqual(mixed.lines.slice(2), [['Paid', 1], ['Waitlisted', 1]])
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

test('observation windows respect append order through clock steps and exclude writes after the snapshot', async t => {
  const output = compileRoutes({ prefix: '.history-clock-' })
  const env = { ...process.env }
  t.after(() => { process.env = env; fs.rmSync(output, { recursive: true, force: true }) })
  Object.assign(process.env, { BOT_DATA_DIR: output, MOCK_MODE: 'false' })
  const { eventHistory } = await import(pathToFileURL(path.join(output, 'api/assistant/history.js')).href)
  const current = { event_name: 'Today', event_datetime: iso(-60), archived: false }
  const read = (rows: object[]) => {
    fs.writeFileSync(path.join(output, 'attendance-history.json'), JSON.stringify({ Today: rows }))
    return eventHistory(current, [current], now, 60).observations
  }
  const first = { at: iso(120), waiting: 3, confirmed: 2, capacity: 4 }
  const full = { ...first, at: iso(10), waiting: 1, confirmed: 4 }
  const concurrent = { ...full, at: new Date(now + 1).toISOString(), waiting: 7 }
  assert.deepEqual(read([first, full, concurrent]), { since: first.at, firstFull: full.at, waitlistChange: -2 })
  assert.deepEqual(read([first, concurrent]), { since: first.at, firstFull: null, waitlistChange: 0 })
  assert.equal(read([concurrent]), undefined)
  const step = { ...full, at: new Date(Date.parse(full.at) - 1000).toISOString(), waiting: 2 }
  assert.deepEqual(read([first, full, step]), { since: first.at, firstFull: full.at, waitlistChange: -1 })
  assert.equal(read([first, full, first]), undefined)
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
    { ...checks['1'], event_name: 'PrivatePast' },
    { ...checks['1'], event_name: 'PrivatePast', registration_timestamp: iso(1500) },
    { ...checks['1'], event_name: 'PrivatePast', registration_timestamp: undefined },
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
  tool = { ...query, name: 'draft_broadcast', roster: 'both', payment: 'unpaid' }
  assert.equal((await ask()).status, 502)
  assert.doesNotMatch(payloads.join(''), /Private|private.png|Hidden|primary_id/)
  assert.doesNotMatch(JSON.stringify(context), /PrivateName|PrivateHandle|private.png|user_id/)
})
