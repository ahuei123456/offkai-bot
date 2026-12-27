import { dashboardTotals, paymentState, reviewRows, type RosterView } from './assistant'
import type { RosterQuery, ToolContext } from './assistantTools'
import type { Attendee, CheckinRecord } from './types'

type Line = [string, string | number]
export type Report = { title: string; lines: Line[]; note?: string; reviews?: RosterView[]; draft?: boolean }

const people = (rows: Attendee[]) => rows.reduce((n, a) => n + 1 + a.extra_people, 0)
const period = (minutes: number) => minutes % 1440 === 0 ? minutes / 1440 + 'd'
  : minutes % 60 === 0 ? minutes / 60 + 'h' : minutes + 'm'
const jst = (time: string) => new Date(time).toLocaleString('en-GB', { timeZone: 'Asia/Tokyo' }) + ' JST'
const payments = {
  paid: 'Paid', review: 'Proof awaiting review', no_proof: 'Unpaid without proof',
  needs_method: 'Awaiting method', unknown: 'Unknown payment', disabled: 'Payments disabled',
  unpaid: 'Unpaid', any: '',
}
const all: RosterQuery = {
  name: 'query_roster', roster: 'attending', arrival: 'any', payment: 'any', names: 'any',
  minGuests: 0, maxGuests: 5, registeredMinutes: 0, checkedMinutes: 0, sort: 'roster', groupBy: 'none',
}

function queryView(q: RosterQuery, now: number, search = ''): RosterView {
  const label = [
    q.roster === 'both' ? 'All registrations' : q.roster === 'waitlist' ? 'Waitlist' : 'Confirmed',
    search, payments[q.payment], q.names === 'missing' && 'Missing names',
    q.arrival === 'checked' && 'Checked in', q.arrival === 'pending' && 'Pending arrival',
    (q.minGuests || q.maxGuests !== 5) && `${q.minGuests}–${q.maxGuests} guests`,
    q.checkedMinutes && 'Arrived in last ' + period(q.checkedMinutes),
    q.registeredMinutes && 'Registered in last ' + period(q.registeredMinutes),
  ].filter(Boolean).join(' · ')
  return { view: 'results', query: q, search, label, now }
}

function counts(labels: string[]): Line[] {
  const counts = new Map<string, number>()
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1)
  return [...counts].sort((a, b) => b[1] - a[1])
}

function simulate(ctx: ToolContext, attending: number, waiting: Attendee[]): Report {
  const { tool, capacity, closedCount } = ctx
  const title = 'Waitlist preview'
  const reviews: RosterView[] = [{ view: 'waitlist', search: '' }]
  const blocked = (note: string): Report => ({ title, lines: [], note, reviews })
  if (tool.name !== 'simulate_waitlist') throw new Error('Expected a simulation')
  if (tool.mode === 'add' && capacity == null) return blocked('There is no venue limit to increase.')
  const target = tool.mode === 'set' ? tool.seats : tool.mode === 'add' ? capacity! + tool.seats : capacity
  if (target !== null && (capacity === null || target < capacity)) {
    if (target < attending) return blocked('Capacity cannot fall below confirmed headcount.')
    if (waiting.length) return blocked('Capacity cannot be reduced with an active waitlist.')
  }
  const limit = Math.min(target ?? Infinity, closedCount ?? Infinity)
  let groups = 0
  let promoted = 0
  const started = ctx.starts && Date.parse(ctx.starts) < ctx.now
  if (!started) {
    for (const a of waiting) {
      const size = 1 + a.extra_people
      if (attending + promoted + size > limit) break
      groups++
      promoted += size
    }
  }
  const lines: Line[] = [
    ['Venue capacity', target ?? 'Unlimited'], ['Groups that fit', groups], ['People promoted', promoted],
    ['Projected headcount', attending + promoted], ['Groups remaining', waiting.length - groups],
  ]
  if (closedCount != null) lines.push(['Closed event limit', closedCount])
  if (limit !== Infinity) lines.push(['Remaining promotable seats', started ? 0 : Math.max(0, limit - attending - promoted)])
  if (waiting[groups]) lines.push(['Next group size', waiting[groups].extra_people + 1])
  return { title, lines, reviews, note: started ? 'Automatic promotions stop after the event starts.'
    : 'Whole groups in queue order. The first group that does not fit stops promotion. No changes made.' }
}

// checkins has already been matched to the current event and registration in useAdminData.
export function runReport(ctx: ToolContext, attendees: Attendee[], checkins: Record<string, CheckinRecord>,
  search = ''): Report {
  const { tool, now, history } = ctx
  const confirmed = attendees.filter(a => a.status === 'attending')
  const waiting = attendees.filter(a => a.status === 'waitlist')
  const totals = dashboardTotals(attendees, checkins)
  const { attendingPeople, checkedInPeople } = totals
  const lines: Line[] = []
  const reviews: RosterView[] = []
  switch (tool.name) {
    case 'query_roster':
    case 'draft_broadcast':
    case 'find_duplicates': {
      const duplicates = tool.name === 'find_duplicates'
      const draft = tool.name === 'draft_broadcast'
      const view: RosterView = duplicates
        ? { view: 'results', query: 'duplicates', label: 'Shared names', search: '', now }
        : queryView(tool, now, search)
      const matches = reviewRows(attendees, checkins, view)
      lines.push(['Registrations', matches.length], ['People including guests', people(matches)])
      if (!duplicates && tool.groupBy !== 'none') {
        lines.push(...counts(matches.map(a => {
          if (tool.groupBy === 'size') return 'Group size ' + (1 + a.extra_people)
          if (a.status === 'waitlist') return 'Waitlisted'
          if (tool.groupBy === 'payment') return payments[paymentState(a)]
          return checkins[a.user_id] ? 'Checked in' : 'Pending arrival'
        })))
      }
      return { title: duplicates ? 'Possible duplicates' : draft ? 'Draft audience' : 'Roster results',
        lines, reviews: [view], draft, note: duplicates ? 'Matching names across registrations can belong to different people.'
          : draft ? 'Review the audience before copying. Nothing was sent.' : undefined }
    }
    case 'payment_audit':
    case 'event_health': {
      const health = tool.name === 'event_health'
      if (health) {
        lines.push(['Confirmed people', attendingPeople], ['Awaiting arrival', attendingPeople - checkedInPeople],
          ['Missing guest names (groups)', totals.missingGuestNameGroups], ['Waitlisted people', totals.waitlistedPeople])
        if (ctx.capacity != null) lines.push(['Venue seats left', ctx.capacity - attendingPeople])
        if (waiting.length) {
          const next = 1 + waiting[0].extra_people
          lines.push(['Next group size', next])
          const limit = Math.min(ctx.capacity ?? Infinity, ctx.closedCount ?? Infinity)
          if (attendingPeople + next > limit) lines.push(['More seats needed for next group', attendingPeople + next - limit])
        }
      }
      if (ctx.paymentsEnabled) {
        for (const payment of ['review', 'needs_method', 'no_proof', 'unknown', 'paid'] as const) {
          const n = confirmed.filter(a => paymentState(a) === payment).length
          if (!health || n) lines.push([payments[payment] + ' (groups)', n])
          if (n && payment !== 'paid') reviews.push(queryView({ ...all, payment }, now))
        }
      }
      if (health && totals.missingGuestNameGroups) reviews.push({ view: 'missing', search: '' })
      if (health && checkedInPeople < attendingPeople) reviews.push({ view: 'pending', search: '' })
      if (health && waiting.length) reviews.push({ view: 'waitlist', search: '' })
      return { title: health ? 'Event readiness' : 'Confirmed payments', lines, reviews,
        note: !ctx.paymentsEnabled ? 'Payment tracking is off.' : 'Check submitted proofs before sending reminders.' }
    }
    case 'simulate_waitlist': return simulate(ctx, attendingPeople, waiting)
    case 'drink_summary': {
      const choices = confirmed.flatMap(a => a.drinks.map(d => d.trim()).filter(Boolean))
      return { title: 'Confirmed drink choices', lines: [['Selections', choices.length], ...counts(choices)],
        note: 'Counts use the recorded drink names. Alcohol content is not tracked.' }
    }
    case 'checkin_analytics': {
      const view = queryView({ ...all, arrival: 'checked', checkedMinutes: tool.minutes, sort: 'recent_checkin' }, now)
      const arrivals = reviewRows(attendees, checkins, view)
      const count = people(arrivals)
      return { title: 'Check-ins · last ' + period(tool.minutes), reviews: [view], lines: [
        ['Groups arriving', arrivals.length], ['People arriving', count], ['People per minute', (count / tool.minutes).toFixed(2)],
        ['Checked in overall', checkedInPeople], ['Still expected', attendingPeople - checkedInPeople],
      ], note: 'Only current check-ins count. Guests check in together.' }
    }
    case 'registration_insights': {
      const view = queryView({ ...all, roster: 'both', registeredMinutes: tool.minutes, sort: 'newest' }, now)
      const signups = reviewRows(attendees, checkins, view)
      const span = period(tool.minutes)
      lines.push(['Active signups in last ' + span, signups.length], ['People in those groups', people(signups)],
        ['Currently on waitlist (recent groups)', signups.filter(a => a.status === 'waitlist').length],
        ['Average confirmed group size', confirmed.length ? (attendingPeople / confirmed.length).toFixed(2) : '—'],
        ['Solo registrations (confirmed)', confirmed.filter(a => !a.extra_people).length])
      if (history?.returning != null && history.currentGroups === confirmed.length) {
        lines.push(['Primary registrants with prior check-ins', history.returning],
          ['No prior check-in found', confirmed.length - history.returning])
      } else lines.push(['Prior check-ins', 'Unavailable'])
      const log = history?.observations
      lines.push(['First observed full', log?.firstFull ? jst(log.firstFull) : 'No record'],
        ['Net waitlist change (people) · ' + span, log?.waitlistChange ?? 'Unavailable'])
      return { title: 'Registration insights', lines, reviews: [view],
        note: 'Signup times cover retained registrations only. Prior check-ins cover primary registrants at earlier accessible events. ' +
          (log ? 'Headcounts recorded since ' + jst(log.since) + '.' : 'No headcount history available.') }
    }
    case 'compare_events': {
      const prev = history?.previous
      if (!prev) return { title: 'Event comparison', lines, note: 'No earlier eligible event with available records.' }
      const pair = (current: number, previous: number) => current + ' vs ' + previous
      return { title: 'Current vs ' + prev.name, lines: [
        ['Confirmed people', pair(attendingPeople, prev.people)], ['Checked in', pair(checkedInPeople, prev.checked)],
        ['Waiting', pair(totals.waitlistedPeople, prev.waiting)],
      ], note: 'The comparison uses the most recent earlier event that has started and has an accessible roster.' }
    }
  }
}
