import type { Attendee, CheckinRecord } from './types'

export const views = {
  pending: 'Awaiting check-in',
  checked: 'Checked in',
  waitlist: 'Waitlist',
  unpaid: 'Unpaid registrations',
  missing: 'Missing guest names',
  lookup: 'Registration search',
}
export type RosterView = { view: keyof typeof views; search: string }
export type ChatMessage = { role: 'user' | 'assistant'; content: string }
export const MAX_BODY_BYTES = 64 * 1024

// Drop whole turns from the outgoing history only. Keep the full answers in the panel.
export function assistantRequestBody(eventName: string, totals: ReturnType<typeof dashboardTotals>, chat: ChatMessage[]) {
  const messages = chat.slice(-7)
  const encoder = new TextEncoder()
  while (true) {
    const body = JSON.stringify({ event_name: eventName, totals, messages })
    if (messages.length <= 1 || encoder.encode(body).byteLength <= MAX_BODY_BYTES) return body
    messages.splice(0, 2)
  }
}

function missingNames(a: Attendee) {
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

export function matchesView(a: Attendee, checkins: Record<string, CheckinRecord>, filter: RosterView) {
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
