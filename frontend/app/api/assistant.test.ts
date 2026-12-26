import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import type { Attendee } from '../lib/types'
// @ts-expect-error TS5097: the Node test runner needs explicit extensions.
import { compileRoutes } from '../../tests/helpers.ts'
// @ts-expect-error TS5097: the Node test runner needs explicit extensions.
import { dashboardTotals, matchesView } from '../lib/assistant.ts'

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

test('assistant is opt-in, scoped, bounded and only suggests known dashboard views', async () => {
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
      OPENAI_API_KEY: 'project-key', OPENAI_MODEL: 'configured-model', OFFKAI_ASSISTANT: 'false' })
    const { POST } = await import(pathToFileURL(path.join(output, 'api/assistant/route.js')).href)
    const request = (patch = {}, key = 'staff-key') => POST(new Request('http://localhost/api/assistant', {
      method: 'POST', headers: { Authorization: 'Bearer ' + key },
      body: JSON.stringify({ event_name: 'PrivateEvent', totals: { ...totals, attendee },
        messages: [{ role: 'user', content: 'Who is waiting?', extra: attendee }], ...patch }),
    }))
    const posts: RequestInit[] = []
    let view = 'waitlist'
    globalThis.fetch = async (url, options) => {
      assert.equal(url, 'https://api.openai.com/v1/responses')
      posts.push(options!)
      const text = JSON.stringify({ answer: 'Review the list.', view, search: '', command: 'delete' })
      return Response.json({ status: 'completed', output: [
        { type: 'reasoning' }, { type: 'message', content: [{ type: 'output_text', text }] },
      ] })
    }
    assert.equal((await request()).status, 503)
    process.env.OFFKAI_ASSISTANT = 'true'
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
    assert.deepEqual(await (await request()).json(), {
      answer: 'Review the list.', filter: { view: 'waitlist', search: '' },
    })
    const post = posts[0]
    assert.equal(new Headers(post.headers).get('authorization'), 'Bearer project-key')
    assert.doesNotMatch(String(post.body), /Private|private.png|191524132624531458|staff-key|project-key/)
    const payload = JSON.parse(String(post.body))
    assert.equal(payload.store, false)
    assert.equal(payload.model, 'configured-model')
    assert.match(payload.instructions, /"capacity":24/)
    view = 'none'
    assert.equal((await (await request({ messages: conversation })).json()).filter, null)
    assert.deepEqual(JSON.parse(String(posts[1].body)).input, conversation)
    view = 'delete'
    assert.equal((await request()).status, 502)
    for (let i = 0; i < 7; i++) await request()
    assert.equal((await request()).status, 429)
    assert.equal(posts.length, 10)
  } finally {
    globalThis.fetch = original
    process.env = env
    fs.rmSync(output, { recursive: true, force: true })
  }
})
