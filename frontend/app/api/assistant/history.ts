import fs from 'node:fs'
import path from 'node:path'
import { matchesCheckin } from '../../lib/checkin'
import type { ToolContext } from '../../lib/assistantTools'
import { getResponsesFilePath, isSelectableForCheckin, readCheckins, readResponses, type EventLike } from '../db'
import { MOCK_ATTENDEES, mockCheckins } from '../mock'

type Observation = { at: string; confirmed: number; waiting: number; capacity: number | null }

function observations(name: string, now: number, minutes: number) {
  try {
    const file = path.join(path.dirname(getResponsesFilePath()), 'attendance-history.json')
    const entries: Observation[] = JSON.parse(fs.readFileSync(file, 'utf8'))[name]
    if (!Array.isArray(entries) || !entries.length) return
    let last = 0
    let baseline: Observation | undefined
    let firstFull: string | null = null
    for (const entry of entries) {
      const time = Date.parse(entry.at)
      if (typeof entry.at !== 'string' || !Object.hasOwn(entry, 'capacity') ||
          !Number.isFinite(time) || time < last || time > now ||
          ![entry.confirmed, entry.waiting, entry.capacity ?? 0].every(n => Number.isSafeInteger(n) && n >= 0)) return
      last = time
      if (time <= now - minutes * 60000) baseline = entry
      if (entry.capacity != null && entry.confirmed >= entry.capacity) firstFull ??= entry.at
    }
    return { since: entries[0].at, firstFull,
      waitlistChange: baseline ? entries[entries.length - 1].waiting - baseline.waiting : null }
  } catch {
    // Optional observations may not exist yet. Never reconstruct them from surviving signups.
    return
  }
}

// Keep all cross-event joins in the admin route, after the relevance and
// tool checks. Only the dashboard receives the resulting aggregates.
export function eventHistory(current: EventLike, events: EventLike[], now: number, minutes?: number) {
  const mock = process.env.MOCK_MODE === 'true'
  const result: NonNullable<ToolContext['history']> = {}
  if (!mock && minutes) result.observations = observations(current.event_name, now, minutes)
  const start = (e: EventLike) => Date.parse(e.event_datetime ?? '')
  const cutoff = Math.min(start(current), now)
  const prior = events.filter(e => isSelectableForCheckin(e) && start(e) < cutoff && e.event_name !== current.event_name)
    .sort((a, b) => start(b) - start(a))
  if (!prior.length) return result
  try {
    const data = mock ? null : readResponses(true)
    const checks = mock ? mockCheckins : readCheckins(true)
    const byEvent = new Map<string, Map<string, typeof checks[number]>>()
    for (const c of checks) {
      if (!byEvent.has(c.event_name)) byEvent.set(c.event_name, new Map())
      byEvent.get(c.event_name)!.set(c.user_id, c)
    }
    const rows = (name: string) => {
      if (data) return data[name]
      const mockRows = MOCK_ATTENDEES[name]
      if (!mockRows) return
      return {
        attendees: mockRows.filter(a => a.status === 'attending').map(a => ({ ...a, timestamp: a.registration_timestamp })),
        waitlist: mockRows.filter(a => a.status === 'waitlist'),
      }
    }
    const seen = new Set<string>()
    let hasRoster = false
    const people = (list: { extra_people: number }[]) => list.reduce((n, a) => n + 1 + (a.extra_people ?? 0), 0)
    for (const { event_name: name } of prior) {
      const roster = rows(name)
      if (!roster) continue
      hasRoster = true
      const checked = roster.attendees.filter(a => matchesCheckin(byEvent.get(name)?.get(a.user_id), name, a.user_id, a.timestamp))
      for (const a of checked) seen.add(a.user_id)
      if (!minutes) {
        result.previous = { name, people: people(roster.attendees), checked: people(checked), waiting: people(roster.waitlist) }
        return result
      }
    }
    const active = rows(current.event_name)
    if (active && hasRoster) {
      result.currentGroups = active.attendees.length
      result.returning = active.attendees.filter(a => seen.has(a.user_id)).length
    }
  } catch {
    // Storage failures are unknown history, never a zero turnout.
    return { observations: result.observations }
  }
  return result
}
