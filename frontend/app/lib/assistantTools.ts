// These are read-only requests. The server validates model output against the
// same allowlist used to build the schema. No arbitrary field names or predicates.
const query = {
  roster: ['attending', 'waitlist', 'both'],
  arrival: ['any', 'checked', 'pending'],
  payment: ['any', 'paid', 'unpaid', 'review', 'no_proof', 'needs_method', 'unknown'],
  names: ['any', 'missing'],
  minGuests: 5, maxGuests: 5,
  registeredMinutes: 525600, checkedMinutes: 525600,
  sort: ['roster', 'largest', 'newest', 'recent_checkin'],
  groupBy: ['none', 'size', 'payment', 'arrival'],
} as const

const specs = {
  query_roster: query,
  draft_broadcast: query,
  payment_audit: {},
  event_health: {},
  simulate_waitlist: { mode: ['current', 'add', 'set'], seats: 1000000 },
  drink_summary: {},
  checkin_analytics: { minutes: 525600 },
  registration_insights: { minutes: 525600 },
  compare_events: {},
  find_duplicates: {},
} as const

type Specs = typeof specs
type ToolName = keyof Specs
type RequestFor<N extends ToolName> = { name: N } & {
  [P in keyof Specs[N]]: Specs[N][P] extends readonly (infer T)[] ? T : number
}
export type AssistantTool = { [N in ToolName]: RequestFor<N> }[ToolName]
export type RosterQuery = RequestFor<'query_roster'> | RequestFor<'draft_broadcast'>

export const toolSchema = {
  anyOf: [
    { type: 'null' },
    ...Object.entries(specs).map(([name, args]) => ({
      type: 'object', additionalProperties: false, required: ['name', ...Object.keys(args)],
      properties: {
        name: { type: 'string', enum: [name] },
        ...Object.fromEntries(Object.entries(args).map(([key, rule]) => [key,
          typeof rule === 'number' ? { type: 'integer', minimum: 0, maximum: rule } : { type: 'string', enum: rule },
        ])),
      },
    })),
  ],
}

export function validTool(value: unknown): value is AssistantTool {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const data = value as Record<string, unknown>
  if (typeof data.name !== 'string' || !Object.hasOwn(specs, data.name)) return false
  const args = Object.entries(specs[data.name as ToolName])
  if (Object.keys(data).length !== args.length + 1) return false
  for (const [key, rule] of args) {
    const v = data[key]
    if (typeof rule === 'number') {
      if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0 || v > rule) return false
    } else if (!rule.some((choice: string) => v === choice)) return false
  }
  switch (data.name) {
    case 'query_roster':
    case 'draft_broadcast':
      return Number(data.minGuests) <= Number(data.maxGuests) &&
        (data.arrival === 'any' || data.roster === 'attending') &&
        (!data.checkedMinutes || (data.roster === 'attending' && data.arrival !== 'pending'))
    case 'simulate_waitlist': return data.mode === 'current' ? data.seats === 0 : Number(data.seats) > 0
    case 'registration_insights':
    case 'checkin_analytics': return Number(data.minutes) > 0
    default: return true
  }
}

export type ToolContext = {
  tool: AssistantTool
  now: number
  capacity: number | null
  closedCount: number | null
  starts: string | null
  paymentsEnabled: boolean
  history?: {
    previous?: { name: string; people: number; checked: number; waiting: number }
    returning?: number
    currentGroups?: number
    observations?: { since: string; firstFull: string | null; waitlistChange: number | null }
  }
}
