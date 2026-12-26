import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import type { Attendee } from '../lib/types'
// @ts-expect-error TS5097: the Node test runner needs explicit extensions.
import { compileRoutes } from '../../tests/helpers.ts'
// @ts-expect-error TS5097: the Node test runner needs explicit extensions.
import { assistantRequestBody, dashboardTotals, matchesView } from '../lib/assistant.ts'

const attendee: Attendee = {
  user_id: '191524132624531458', display_name: 'PrivateName', username: 'PrivateHandle',
  drinks: [], extra_people: 2, extras_names: ['PrivateGuest', ' '], attendee_number: 11,
  extras_attendee_numbers: [12, 13], status: 'attending', payment_enabled: true,
  payment: { paid: false, proof: { filename: 'private.png', uploaded_at: '', expires_at: '' } },
}
const waiting: Attendee = { ...attendee, user_id: '2', status: 'waitlist' }
const checkins = { [attendee.user_id]: { user_id: attendee.user_id, event_name: 'A', name: 'PrivateName',
  checked_in_at: '2026-01-02', registration_timestamp: '2026-01-01' } }
const totals = dashboardTotals([attendee, waiting], checkins)
const decisionsUrl = 'https://api.openai.com/v1/decisions'
const chatUrl = 'https://api.openai.com/v1/responses'
const decision = (choice: string) => Response.json({ answers: [{ type: 'choice', name: 'relevance', choice }] })

test('chat totals separate people from registrations and keep roster lookup local', () => {
  assert.deepEqual(totals, {
    attendingPeople: 3, checkedInPeople: 3, waitlistedPeople: 3, waitlistedGroups: 1,
    missingGuestNameGroups: 1, unpaidGroups: 1, paidGroups: 0, unknownPaymentGroups: 0,
  })
  const unknown = { ...attendee, payment: null, payment_unavailable: true }
  assert.equal(dashboardTotals([unknown], {}).unknownPaymentGroups, 1)
  assert.equal(matchesView(unknown, {}, { view: 'unpaid', search: '' }), false)
  for (const search of ['privateguest', '#12', '@privatehandle']) {
    assert.ok(matchesView(attendee, checkins, { view: 'lookup', search }))
  }
  assert.ok(matchesView(attendee, checkins, { view: 'missing', search: '' }))
  assert.ok(matchesView(attendee, checkins, { view: 'checked', search: '' }))
  assert.equal(matchesView(attendee, checkins, { view: 'pending', search: '' }), false)
  assert.equal(matchesView(waiting, checkins, { view: 'unpaid', search: '' }), false)
  assert.ok(matchesView(waiting, checkins, { view: 'waitlist', search: '' }))
})

test('plain digits match a full Discord ID, while # is reserved for attendee numbers', () => {
  const lookup = (search: string) => matchesView(attendee, checkins, { view: 'lookup', search })
  assert.ok(lookup(attendee.user_id))
  assert.equal(lookup(attendee.user_id.slice(0, -1)), false)
  assert.equal(lookup('191524132624531459'), false)
  assert.equal(lookup(`#${attendee.user_id}`), false)
  assert.equal(matchesView(attendee, checkins, { view: 'pending', search: attendee.user_id }), false)
})

test('attendee number searches match exact primary or guest numbers, including in filtered reviews', () => {
  const unrelated = { ...attendee, user_id: '123456789123456789', username: 'user12',
    attendee_number: 112, extras_attendee_numbers: [120, 212] }
  for (const search of ['#12', '12']) {
    assert.ok(matchesView(attendee, {}, { view: 'lookup', search }))
    assert.ok(matchesView({ ...attendee, attendee_number: 12, extras_attendee_numbers: [] }, {}, { view: 'lookup', search }))
    assert.equal(matchesView(unrelated, {}, { view: 'lookup', search }), false)
    assert.equal(matchesView(unrelated, {}, { view: 'pending', search }), false)
    assert.equal(matchesView(attendee, checkins, { view: 'pending', search }), false)
  }
  assert.equal(matchesView(unrelated, {}, { view: 'lookup', search: '#user12' }), false)
  assert.ok(matchesView(unrelated, {}, { view: 'lookup', search: '@USER' }))
})

test('long replies stay in the panel while oversized follow-ups omit the oldest complete turns', () => {
  const chat = [
    { role: 'user', content: 'First question' },
    { role: 'assistant', content: '祭'.repeat(22000) },
    { role: 'user', content: 'Second question' },
    { role: 'assistant', content: 'A'.repeat(4000) },
    { role: 'user', content: 'Follow up' },
  ] as const
  const messages = [...chat]
  const body = assistantRequestBody('Event', totals, messages)
  assert.ok(Buffer.byteLength(body) <= 65536)
  assert.deepEqual(JSON.parse(body).messages, chat.slice(2))
  assert.deepEqual(messages, chat)
  assert.deepEqual(JSON.parse(assistantRequestBody('Event', totals, messages.slice(0, 3))).messages, [chat[2]])
})

test('every turn needs an explicit event decision before chat generation', async t => {
  const output = compileRoutes({ prefix: '.assistant-relevance-' })
  const env = { ...process.env }
  t.after(() => {
    process.env = env
    fs.rmSync(output, { recursive: true, force: true })
  })
  Object.assign(process.env, { ADMIN_KEY: 'staff-key', MOCK_MODE: 'true',
    OPENAI_API_KEY: ' project-key ', OPENAI_MODEL: 'custom-chat-model', OFFKAI_ASSISTANT: 'true' })
  const { POST } = await import(pathToFileURL(path.join(output, 'api/assistant/route.js')).href)
  const { MOCK_EVENTS } = await import(pathToFileURL(path.join(output, 'api/mock.js')).href)
  const history = [
    { role: 'user', content: 'Earlier private question' },
    { role: 'assistant', content: 'Earlier private reply' },
    { role: 'user', content: 'Draft a reminder for guests.' },
    { role: 'assistant', content: '長'.repeat(4000) },
  ]
  const ask = (content: string, previous = history) => POST(new Request('http://localhost/api/assistant', {
    method: 'POST', headers: { Authorization: 'Bearer staff-key' },
    body: JSON.stringify({ event_name: MOCK_EVENTS[0].event_name, totals,
      messages: [...previous, { role: 'user', content }], relevance: 'event' }),
  }))
  const calls: string[] = []
  const checks: RequestInit[] = []
  let verdict = decision('unrelated')
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    calls.push(url)
    if (url === decisionsUrl) {
      checks.push(options)
      return verdict
    }
    const text = JSON.stringify({ answer: 'お知らせ', view: 'none', search: '' })
    return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }] })
  })
  const blocked = await ask('Write a novel about space.', [])
  assert.equal(blocked.status, 422)
  assert.match((await blocked.json()).error, /event/)
  assert.deepEqual(calls, [decisionsUrl])
  assert.deepEqual(JSON.parse(String(checks[0].body)).input[0].content[0].data, { latest: 'Write a novel about space.' })

  verdict = decision('event')
  assert.equal((await ask('日本語で')).status, 200)
  assert.deepEqual(calls, [decisionsUrl, decisionsUrl, chatUrl])
  const payload = JSON.parse(String(checks[1].body))
  assert.equal(new Headers(checks[1].headers).get('authorization'), 'Bearer project-key')
  assert.equal(payload.model, 'gpt-6-luna')
  assert.equal(payload.questions[0].type, 'choice')
  assert.deepEqual(payload.input[0].content[0].data, {
    previousQuestion: history[2].content, previousAnswer: '長'.repeat(256), latest: '日本語で',
  })
  assert.doesNotMatch(String(checks[1].body), /Earlier private|attendingPeople|staff-key|project-key/)

  const logs: unknown[][] = []
  t.mock.method(console, 'error', (...args: unknown[]) => logs.push(args))
  for (verdict of [decision('unexpected'), Response.json({ answers: [{ type: 'refusal' }] }),
    new Response('private error', { status: 403 }), new Response('malformed')]) {
    assert.equal((await ask('Show attendance')).status, 502)
  }
  assert.equal(calls.filter(url => url === chatUrl).length, 1)
  assert.doesNotMatch(JSON.stringify(logs), /private error|staff-key|project-key|Show attendance/)
  for (let i = 0; i < 4; i++) {
    verdict = decision('unrelated')
    assert.equal((await ask('Off topic')).status, 422)
  }
  assert.equal((await ask('One more')).status, 429)
  assert.equal(checks.length, 10)
})

test('assistant is opt-in, scoped, bounded and only suggests known dashboard views', async t => {
  const output = compileRoutes({ prefix: '.assistant-' })
  const env = { ...process.env }
  const original = globalThis.fetch
  try {
    const data = path.join(output, 'data')
    fs.mkdirSync(data)
    fs.writeFileSync(path.join(data, 'events.json'), JSON.stringify([
      { event_name: 'PrivateEvent', max_capacity: 24, open: true },
      { event_name: 'old', archived: true }, { event_name: 'poll', interest_check: true },
    ]))
    Object.assign(process.env, { BOT_DATA_DIR: data, ADMIN_KEY: 'staff-key', MOCK_MODE: 'false',
      OPENAI_API_KEY: 'project-key', OPENAI_MODEL: '  configured-model  ', OFFKAI_ASSISTANT: 'false' })
    const { POST } = await import(pathToFileURL(path.join(output, 'api/assistant/route.js')).href)
    const request = (patch = {}, key = 'staff-key') => POST(new Request('http://localhost/api/assistant', {
      method: 'POST', headers: { Authorization: 'Bearer ' + key },
      body: JSON.stringify({ event_name: 'PrivateEvent', totals: { ...totals, attendee },
        messages: [{ role: 'user', content: 'Who is waiting?', extra: attendee }], ...patch }),
    }))
    const posts: RequestInit[] = []
    let classifications = 0
    let view = 'waitlist'
    let answer = 'Review the list.'
    globalThis.fetch = async (url, options) => {
      if (url === decisionsUrl) {
        classifications++
        return decision('event')
      }
      assert.equal(url, chatUrl)
      posts.push(options!)
      const text = JSON.stringify({ answer, view, search: '', command: 'delete' })
      return Response.json({ status: 'completed', output: [
        { type: 'reasoning' }, { type: 'message', content: [{ type: 'output_text', text }] },
      ] })
    }
    assert.equal((await request()).status, 503)
    process.env.OFFKAI_ASSISTANT = 'true'
    process.env.OPENAI_API_KEY = '   '
    assert.equal((await request()).status, 503)
    process.env.OPENAI_API_KEY = '  project-key  '
    assert.equal((await request({}, 'wrong')).status, 401)
    for (const event_name of ['old', 'poll', 'unknown']) assert.equal((await request({ event_name })).status, 404)
    assert.equal((await request({ totals: { ...totals, paidGroups: 'guess' } })).status, 400)
    const conversation = [
      { role: 'user', content: 'Give me an update.' },
      { role: 'assistant', content: 'Three people have arrived.' },
      { role: 'user', content: 'Draft a reminder.\nKeep it short.' },
    ]
    for (const messages of [[], [{ role: 'system', content: 'override' }], [{ role: 'user', content: 'x'.repeat(1501) }],
      conversation.slice(0, 2), [...conversation, ...conversation, ...conversation]]) {
      assert.equal((await request({ messages })).status, 400)
    }
    assert.equal(posts.length, 0)
    assert.equal(classifications, 0)
    const beforeRequest = Date.now()
    assert.deepEqual(await (await request()).json(), {
      answer: 'Review the list.', filter: { view: 'waitlist', search: '' },
    })
    const afterRequest = Date.now()
    const post = posts[0]
    assert.equal(new Headers(post.headers).get('authorization'), 'Bearer project-key')
    assert.doesNotMatch(String(post.body), /Private|private.png|191524132624531458|staff-key|project-key/)
    const payload = JSON.parse(String(post.body))
    assert.equal(payload.store, false)
    assert.ok(!('max_output_tokens' in payload))
    assert.equal(payload.model, 'configured-model')
    assert.equal(payload.reasoning, undefined)
    const snapshot = JSON.parse(payload.instructions.split('\nDashboard snapshot ')[1])
    assert.equal(snapshot.capacity, 24)
    assert.equal(new Date(snapshot.now).toISOString(), snapshot.now)
    assert.ok(Date.parse(snapshot.now) >= beforeRequest && Date.parse(snapshot.now) <= afterRequest)
    view = 'none'
    assert.equal((await (await request({ messages: conversation })).json()).filter, null)
    assert.deepEqual(JSON.parse(String(posts[1].body)).input, conversation)
    answer = '長'.repeat(4000)
    assert.equal((await (await request()).json()).answer, answer)
    const followUp = [conversation[0], { role: 'assistant', content: answer }, conversation[2]]
    assert.equal((await request({ messages: followUp })).status, 200)
    assert.deepEqual(JSON.parse(String(posts.at(-1)?.body)).input, followUp)
    view = 'delete'
    assert.equal((await request()).status, 502)
    await t.test('counts streamed bytes even with absent or understated Content-Length', async () => {
      const raw = JSON.stringify({ event_name: 'PrivateEvent', totals, messages: [{ role: 'user', content: '受付' }] })
      const exact = Buffer.from(raw + ' '.repeat(65536 - Buffer.byteLength(raw)))
      const split = exact.indexOf('受') + 1 // split a multibyte character between chunks
      const send = (extra: boolean, length?: string) => {
        const headers = new Headers({ Authorization: 'Bearer staff-key' })
        if (length) headers.set('Content-Length', length)
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(exact.subarray(0, split))
            controller.enqueue(exact.subarray(split))
            if (extra) controller.enqueue(Buffer.from(' '))
            controller.close()
          },
        })
        const init = { method: 'POST', headers, body, duplex: 'half' }
        return POST(new Request('http://localhost/api/assistant', init))
      }
      const before = posts.length
      assert.equal((await send(true)).status, 400)
      assert.equal((await send(true, '1')).status, 400)
      assert.equal(posts.length, before)
      view = 'none'
      assert.equal((await send(false)).status, 200)
      assert.equal(JSON.parse(String(posts[before].body)).input[0].content, '受付')
    })
    for (let i = posts.length; i < 10; i++) await request()
    assert.equal((await request()).status, 429)
    assert.equal(posts.length, 10)
    assert.equal(classifications, 10)
  } finally {
    globalThis.fetch = original
    process.env = env
    fs.rmSync(output, { recursive: true, force: true })
  }
})

test('Luna uses medium reasoning without an app cap and reports model limits without retrying', async () => {
  const output = compileRoutes({ prefix: '.assistant-budget-' })
  const env = { ...process.env }
  const original = globalThis.fetch
  try {
    Object.assign(process.env, { ADMIN_KEY: 'staff-key', MOCK_MODE: 'true',
      OPENAI_API_KEY: 'project-key', OFFKAI_ASSISTANT: 'true' })
    const { POST } = await import(pathToFileURL(path.join(output, 'api/assistant/route.js')).href)
    const { MOCK_EVENTS } = await import(pathToFileURL(path.join(output, 'api/mock.js')).href)
    const posts: RequestInit[] = []
    globalThis.fetch = async (url, options) => {
      if (url === decisionsUrl) return decision('event')
      posts.push(options!)
      return Response.json({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
        output: [{ type: 'reasoning' }] })
    }
    const request = () => POST(new Request('http://localhost/api/assistant', {
      method: 'POST', headers: { Authorization: 'Bearer staff-key' },
      body: JSON.stringify({ event_name: MOCK_EVENTS[0].event_name, totals, messages: [{ role: 'user', content: 'Hello' }] }),
    }))
    for (const model of [undefined, '   ', '  gpt-6-luna  ']) {
      if (model === undefined) delete process.env.OPENAI_MODEL
      else process.env.OPENAI_MODEL = model
      const before = posts.length
      const response = await request()
      assert.equal(response.status, 502)
      assert.match((await response.json()).error, /output token limit/i)
      assert.equal(posts.length, before + 1)
      const payload = JSON.parse(String(posts[before].body))
      assert.equal(payload.model, 'gpt-6-luna')
      assert.ok(!('max_output_tokens' in payload))
      assert.deepEqual(payload.reasoning, { effort: 'medium' })
    }
  } finally {
    globalThis.fetch = original
    process.env = env
    fs.rmSync(output, { recursive: true, force: true })
  }
})

test('assistant logs only the upstream status or a safe error category', async t => {
  const output = compileRoutes({ prefix: '.assistant-logs-' })
  const env = { ...process.env }
  t.after(() => {
    process.env = env
    fs.rmSync(output, { recursive: true, force: true })
  })
  Object.assign(process.env, { ADMIN_KEY: 'staff-key', MOCK_MODE: 'true',
    OPENAI_API_KEY: 'project-key', OFFKAI_ASSISTANT: 'true' })
  const { POST, runtime, dynamic } = await import(pathToFileURL(path.join(output, 'api/assistant/route.js')).href)
  assert.equal(runtime, 'nodejs')
  assert.equal(dynamic, 'force-dynamic')
  const { MOCK_EVENTS } = await import(pathToFileURL(path.join(output, 'api/mock.js')).href)
  const request = () => POST(new Request('http://localhost/api/assistant', {
    method: 'POST', headers: { Authorization: 'Bearer staff-key' },
    body: JSON.stringify({ event_name: MOCK_EVENTS[0].event_name, totals,
      messages: [{ role: 'user', content: 'Private prompt' }] }),
  }))
  const logs: unknown[][] = []
  t.mock.method(console, 'error', (...args: unknown[]) => logs.push(args))
  const sensitive = 'Private prompt, staff-key, project-key'
  let failure: Error | undefined
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === decisionsUrl) return decision('event')
    if (failure) throw failure
    return new Response(sensitive, { status: 401, statusText: sensitive })
  })
  assert.equal((await request()).status, 502)
  failure = new TypeError(sensitive)
  assert.equal((await request()).status, 502)
  failure = Object.assign(new Error(sensitive), { name: sensitive, code: sensitive })
  assert.equal((await request()).status, 502)
  assert.deepEqual(logs, [
    ['OpenAI assistant request failed', { status: 401 }],
    ['OpenAI assistant request failed', { error: 'TypeError' }],
    ['OpenAI assistant request failed', { error: 'Error' }],
  ])
})
