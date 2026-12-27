import type { Attendee, CheckinRecord } from './types'
import type { RosterQuery } from './assistantTools'

export const views = {
  pending: 'Awaiting check-in',
  checked: 'Checked in',
  waitlist: 'Waitlist',
  unpaid: 'Unpaid registrations',
  missing: 'Missing guest names',
  lookup: 'Registration search',
}
export type RosterView = { view: keyof typeof views; search: string } | {
  view: 'results'
  label: string
  search: string
  now: number
  query: RosterQuery | 'duplicates'
}
export function reviewLabel(filter: RosterView) {
  return filter.view === 'results' ? filter.label : [views[filter.view], filter.search].join(' ').trim()
}
export type ChatMessage = { role: 'user' | 'assistant'; content: string }
export const MAX_BODY_BYTES = 64 * 1024

// Drop whole turns from the outgoing history only. Keep the full answers in the panel.
export function assistantRequestBody(eventName: string, totals: ReturnType<typeof dashboardTotals>, chat: ChatMessage[]) {
  // Local report rows and review actions never enter follow-up prompts.
  const messages = chat.slice(-7).map(({ role, content }) => ({ role, content }))
  const encoder = new TextEncoder()
  while (true) {
    const body = JSON.stringify({ event_name: eventName, totals, messages })
    if (messages.length <= 1 || encoder.encode(body).byteLength <= MAX_BODY_BYTES) return body
    messages.splice(0, 2)
  }
}

export function missingNames(a: Attendee) {
  return a.extras_names.slice(0, a.extra_people).filter(n => n?.trim()).length < a.extra_people
}

// Use the dashboard's registration-bound check-ins and payment records. Only
// counts leave the browser automatically, even when a search has one result.
export function dashboardTotals(attendees: Attendee[], checkins: Record<string, CheckinRecord>) {
  const attending = attendees.filter(a => a.status === 'attending')
  const waiting = attendees.filter(a => a.status === 'waitlist')
  const people = (rows: Attendee[]) => rows.reduce((n, a) => n + 1 + a.extra_people, 0)
  return {
    attendingPeople: people(attending),
    checkedInPeople: people(attending.filter(a => checkins[a.user_id])),
    waitlistedPeople: people(waiting),
    waitlistedGroups: waiting.length,
    missingGuestNameGroups: attending.filter(missingNames).length,
    unpaidGroups: attending.filter(a => a.payment?.paid === false).length,
    paidGroups: attending.filter(a => a.payment?.paid).length,
    unknownPaymentGroups: attending.filter(a => a.payment_enabled && !a.payment).length,
  }
}

export function matchesView(a: Attendee, checkins: Record<string, CheckinRecord>, filter: Exclude<RosterView, { view: 'results' }>) {
  const search = filter.search.trim().toLowerCase()
  const q = search.replace(/^[@#]/, '')
  const plainDigits = /^\d+$/.test(search)
  if (search.startsWith('#') || plainDigits) {
    const matchesUserId = plainDigits && search === a.user_id
    const numbers = [a.attendee_number, ...(a.extras_attendee_numbers ?? [])]
    if (!matchesUserId && !numbers.some(n => n != null && String(n) === q)) return false
  } else if (q && ![a.username, a.display_name, ...a.extras_names].some(name => name?.toLowerCase().includes(q))) {
    return false
  }
  if (filter.view === 'lookup') return !!q
  if (filter.view === 'waitlist') return a.status === 'waitlist'
  if (a.status !== 'attending') return false
  switch (filter.view) {
    case 'pending': return !checkins[a.user_id]
    case 'checked': return !!checkins[a.user_id]
    case 'unpaid': return a.payment?.paid === false
    case 'missing': return missingNames(a)
  }
}

export function paymentState(a: Attendee) {
  if (!a.payment_enabled) return 'disabled'
  if (a.payment_unavailable || !a.payment) return 'unknown'
  if (a.payment.paid) return 'paid'
  if (a.payment_method_required) return 'needs_method'
  return a.payment.proof ? 'review' : 'no_proof'
}

function recent(iso: string | undefined | null, now: number, minutes: number) {
  const elapsed = now - Date.parse(iso ?? '')
  return elapsed >= 0 && elapsed <= minutes * 60000
}

// Compare names across distinct registrations, including guests. A shared
// display name is just a reason to review, never proof of a duplicate.
function duplicateRows(rows: Attendee[]) {
  const owners = new Map<string, Attendee>()
  const flagged = new Set<Attendee>()
  for (const a of rows) {
    for (const raw of [a.display_name || a.username, ...a.extras_names.slice(0, a.extra_people)]) {
      const name = raw?.normalize('NFKC').trim().toLowerCase()
      if (!name) continue
      const first = owners.get(name)
      if (first && first !== a) {
        flagged.add(first)
        flagged.add(a)
      } else owners.set(name, a)
    }
  }
  return flagged
}

export function reviewRows(rows: Attendee[], checkins: Record<string, CheckinRecord>, filter: RosterView,
  sticky: (a: Attendee) => boolean = () => false) {
  if (filter.view !== 'results') return rows.filter(a => sticky(a) || matchesView(a, checkins, filter))
  const { query: q, now, search } = filter
  if (q === 'duplicates') {
    const duplicates = duplicateRows(rows)
    return rows.filter(a => sticky(a) || duplicates.has(a))
  }
  const matches = rows.filter(a => {
    if (sticky(a)) return true
    if (q.roster !== 'both' && a.status !== q.roster) return false
    if (search && !matchesView(a, checkins, { view: 'lookup', search })) return false
    if (a.extra_people < q.minGuests || a.extra_people > q.maxGuests) return false
    if (q.names === 'missing' && !missingNames(a)) return false
    const checkin = checkins[a.user_id]
    if (q.arrival !== 'any' && (q.arrival === 'checked') !== !!checkin) return false
    if (q.checkedMinutes && !recent(checkin?.checked_in_at, now, q.checkedMinutes)) return false
    if (q.registeredMinutes && !recent(a.registration_timestamp, now, q.registeredMinutes)) return false
    const payment = paymentState(a)
    if (q.payment === 'unpaid') return ['review', 'no_proof', 'needs_method'].includes(payment)
    return q.payment === 'any' || q.payment === payment
  })
  const time = (a: Attendee) => Date.parse((q.sort === 'newest'
    ? a.registration_timestamp : checkins[a.user_id]?.checked_in_at) ?? '') || 0
  if (q.sort === 'largest') matches.sort((a, b) => b.extra_people - a.extra_people)
  if (q.sort === 'newest' || q.sort === 'recent_checkin') matches.sort((a, b) => time(b) - time(a))
  return matches
}
