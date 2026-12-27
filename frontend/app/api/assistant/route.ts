import { dashboardTotals, MAX_BODY_BYTES, views, type ChatMessage } from '../../lib/assistant'
import { isSelectableForCheckin, readEvents } from '../db'
import { MOCK_EVENTS } from '../mock'
import { parseEventParam } from '../validation'
import { assistantEnabled } from './config'
import { checkRelevance } from './relevance'
import { toolSchema, validTool } from '../../lib/assistantTools'
import { eventHistory } from './history'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const DEFAULT_MODEL = 'gpt-6-luna'

async function readBody(request: Request) {
  if (!request.body) return null
  const reader = request.body.getReader()
  const bytes = Buffer.alloc(MAX_BODY_BYTES)
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return JSON.parse(bytes.toString('utf8', 0, size))
      if (size + value.byteLength > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => {})
        return null
      }
      bytes.set(value, size)
      size += value.byteLength
    }
  } finally {
    reader.releaseLock()
  }
}

// One shared staff credential today, so bound usage across all rooms in this process.
const requests: number[] = []
function allowRequest() {
  const now = Date.now()
  while (requests.length && requests[0] <= now - 60_000) requests.shift()
  if (requests.length >= 10) return false
  requests.push(now)
  return true
}

const instructions = `You help Offkai organizers manage the selected event. Use only the latest snapshot
for facts. Counts include guests for people, and count registrations for groups. Payment counts
cover attending groups only. Never infer unpaid status from unknown or disabled payments.
Use JST for dates. Answer concisely in the user's language. Be playful when asked.
You may draft messages, but cannot send them or make changes. Never claim an action was taken.
Suggest a roster view for staff to review and act on with the dashboard controls.
Use lookup for one person, waitlist for promotions, pending for outstanding check-ins,
checked for arrivals, missing for missing guest names, unpaid for outstanding payments,
or none when no list is needed. Search is an optional name, handle or number copied
from the user, required for lookup. Leave it empty to show a whole list.
You cannot see individual records or tool results. Never invent them. A local report appears below your
answer. For tool requests briefly introduce the report in the user's language without guessing results.
Choose one tool, or null for ordinary chat and simple views. For tools set view to none.
query_roster: combine roster, payment, arrival, name completeness, guest counts, rolling time windows,
sorting and grouping. Use search only for a person or number supplied by the user. Default to attending,
any arrival/payment/names, 0 through 5 guests (excluding primary), 0 minutes for no time constraint,
roster sort, no grouping. Solo means maxGuests 0. Arrival and payment filters require roster attending.
For waitlist or both, set arrival and payment to any and checkedMinutes to 0.
Payment review means unpaid with proof. no_proof means unpaid without proof and not awaiting method.
draft_broadcast: answer with just the requested message, using the same filters for its intended audience.
payment_audit: confirmed payment breakdown. event_health: event briefing or readiness.
simulate_waitlist: hypothetical FIFO promotion. For extra seats use add, for absolute capacity use set,
otherwise current with seats 0. drink_summary: confirmed choices by drink, no alcohol classification.
checkin_analytics: arrival rate (default 15 minutes). registration_insights: signup trends, group sizes,
prior check-ins, first observed full or net waitlist change (default 1440 minutes).
compare_events: compare turnout to the previous accessible started event only.
find_duplicates: possible matching names across registrations. No tool sends messages or writes data.`

const format = {
  type: 'json_schema', name: 'offkai_reply', strict: true,
  schema: {
    type: 'object', additionalProperties: false, required: ['answer', 'view', 'search', 'tool'],
    properties: {
      answer: { type: 'string' },
      view: { type: 'string', enum: ['none', ...Object.keys(views)] },
      search: { type: 'string' },
      tool: toolSchema,
    },
  },
}

function error(status: number, message: string) {
  return Response.json({ error: message }, { status })
}

export async function POST(request: Request) {
  const key = process.env.ADMIN_KEY
  if (!key || request.headers.get('authorization') !== `Bearer ${key}`) return error(401, 'Sign in again.')
  if (!assistantEnabled()) return error(503, 'The assistant is disabled.')
  const invalid = error(400, 'Check your message and selected event.')
  if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES) return invalid
  const body = await readBody(request).catch(() => null)
  const eventName = parseEventParam(body?.event_name)
  if (!eventName || !Array.isArray(body.messages) || !body.messages.length ||
      body.messages.length > 7 || body.messages.length % 2 !== 1) return invalid
  const messages: ChatMessage[] = []
  for (const m of body.messages) {
    const role = messages.length % 2 ? 'assistant' : 'user'
    if (m?.role !== role || typeof m.content !== 'string' || !m.content.trim() ||
        (role === 'user' && m.content.length > 1500)) return invalid
    messages.push({ role, content: m.content })
  }
  const totals: Record<string, number> = {}
  for (const field of Object.keys(dashboardTotals([], {}))) {
    const value = body.totals?.[field]
    if (!Number.isSafeInteger(value) || value < 0) return invalid
    totals[field] = value
  }
  const events = process.env.MOCK_MODE === 'true' ? MOCK_EVENTS : readEvents()
  const event = events.find(e => e.event_name === eventName && isSelectableForCheckin(e))
  if (!event) return error(404, 'This event is unavailable. Refresh the dashboard.')
  if (!allowRequest()) return error(429, 'The assistant is busy. Try again in a minute.')

  try {
    const headers = { Authorization: `Bearer ${process.env.OPENAI_API_KEY?.trim()}`, 'Content-Type': 'application/json' }
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(45000)])
    const relevance = await checkRelevance(messages, headers, signal)
    if (relevance === 'unrelated') {
      return error(422, 'Please ask about this event, the roster, or the admin panel. You can also draft an event message.')
    }
    if (relevance !== 'event') return error(502, 'Could not check message relevance. Please try again later.')

    const snapshot = {
      ...totals, capacity: event.max_capacity ?? null, signupsOpen: event.open,
      now: new Date().toISOString(), starts: event.event_datetime, deadline: event.event_deadline,
      paymentsEnabled: 'signup_form' in event && !!Object.keys(event.signup_form?.payment_methods ?? {}).length,
    }
    const model = process.env.OPENAI_MODEL?.trim() || DEFAULT_MODEL
    const response = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST', headers, signal,
      body: JSON.stringify({
        model, store: false,
        // Other configured models may not accept reasoning parameters.
        ...(model === DEFAULT_MODEL ? { reasoning: { effort: 'medium' } } : {}),
        instructions: instructions + '\nDashboard snapshot ' + JSON.stringify(snapshot),
        input: messages, text: { format },
      }),
    })
    if (!response.ok) {
      console.error('OpenAI assistant request failed', { status: response.status })
      return error(502, 'OpenAI is unavailable. Check your project settings or try again later.')
    }
    const result = await response.json()
    if (result.status === 'incomplete' && result.incomplete_details?.reason === 'max_output_tokens') {
      return error(502, 'The assistant reached its output token limit. Ask for a shorter answer or split your question.')
    }
    const message = result.output?.find((item: { type: string }) => item.type === 'message')
    const text = message?.content?.find((part: { type: string }) => part.type === 'output_text')?.text
    if (result.status !== 'completed' || !text) return error(502, 'No complete answer. Try a shorter question.')
    const { answer, view, search, tool } = JSON.parse(text)
    if (typeof answer !== 'string' || !answer.trim() ||
        typeof view !== 'string' || (view !== 'none' && !Object.hasOwn(views, view)) ||
        typeof search !== 'string' || search.length > 100 || (view === 'lookup' && !search.trim())) {
      return error(502, 'Invalid assistant reply. Try rephrasing.')
    }
    if (tool != null) {
      if (!validTool(tool)) return error(502, 'Invalid report request. Try rephrasing.')
      const now = Date.now()
      const history = tool.name === 'compare_events' || tool.name === 'registration_insights'
        ? eventHistory(event, events, now, tool.name === 'registration_insights' ? tool.minutes : undefined)
        : undefined
      return Response.json({ answer, filter: null, search: search.trim(), context: {
        tool, now, history, capacity: snapshot.capacity, starts: snapshot.starts ?? null,
        paymentsEnabled: snapshot.paymentsEnabled,
        closedCount: 'closed_attendance_count' in event ? event.closed_attendance_count ?? null : null,
      } })
    }
    return Response.json({ answer, filter: view === 'none' ? null : { view, search: search.trim() } })
  } catch (failure) {
    // Exception messages and upstream payloads can contain chat text or credentials.
    const name = failure instanceof Error ? failure.name : ''
    const category = ['AbortError', 'TimeoutError', 'TypeError', 'SyntaxError'].includes(name) ? name : 'Error'
    console.error('OpenAI assistant request failed', { error: category })
    return error(502, 'Could not get a reply. Try again later.')
  }
}
