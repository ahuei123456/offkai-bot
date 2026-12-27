// These are read-only requests. The server validates model output against the
// same allowlist used to build the schema. No arbitrary field names or predicates.
const integer = (minimum: number, maximum: number) => ({ type: 'integer', minimum, maximum } as const)
const query = {
  names: ['any', 'missing'],
  minGuests: integer(0, 5), maxGuests: integer(0, 5),
  registeredMinutes: integer(0, 525600),
  sort: ['roster', 'largest', 'newest', 'recent_checkin'],
  groupBy: ['none', 'size', 'payment', 'arrival'],
} as const

const rosters = [
  { ...query, roster: ['attending'], arrival: ['any', 'checked', 'pending'], checkedMinutes: integer(0, 525600),
    payment: ['any', 'paid', 'unpaid', 'review', 'no_proof', 'needs_method', 'unknown'] },
  { ...query, roster: ['waitlist', 'both'], arrival: ['any'], checkedMinutes: integer(0, 0), payment: ['any'] },
] as const

const specs = {
  query_roster: rosters,
  draft_broadcast: rosters,
  payment_audit: [{}],
  event_health: [{}],
  simulate_waitlist: [
    { mode: ['current'], seats: integer(0, 0) },
    { mode: ['add', 'set'], seats: integer(1, 1000000) },
  ],
  drink_summary: [{}],
  checkin_analytics: [{ minutes: integer(1, 525600) }],
  registration_insights: [{ minutes: integer(1, 525600) }],
  compare_events: [{}],
  find_duplicates: [{}],
} as const

type Specs = typeof specs
type ToolName = keyof Specs
type Args<N extends ToolName> = Specs[N][number]
type RequestFor<N extends ToolName> = { name: N } & {
  [P in keyof Args<N>]: Args<N>[P] extends readonly (infer T)[] ? T : number
}
export type AssistantTool = { [N in ToolName]: RequestFor<N> }[ToolName]
export type RosterQuery = RequestFor<'query_roster'> | RequestFor<'draft_broadcast'>

type Rules = Record<string, readonly string[] | ReturnType<typeof integer>>

function variantSchema(name: string, args: Rules) {
  return {
    type: 'object', additionalProperties: false, required: ['name', ...Object.keys(args)],
    properties: {
      name: { type: 'string', enum: [name] },
      ...Object.fromEntries(Object.entries(args).map(([key, rule]) =>
        [key, 'type' in rule ? rule : { type: 'string', enum: rule }])),
    },
  }
}

export const toolSchema = {
  anyOf: [
    { type: 'null' },
    ...Object.entries(specs).flatMap(([name, variants]) => variants.map(args => variantSchema(name, args))),
  ],
}

export function validTool(value: unknown): value is AssistantTool {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const data = value as Record<string, unknown>
  if (typeof data.name !== 'string' || !Object.hasOwn(specs, data.name)) return false
  const variants: readonly Rules[] = specs[data.name as ToolName]
  const matches = variants.some(args => Object.keys(data).length === Object.keys(args).length + 1 &&
    Object.entries(args).every(([key, rule]) => {
      const v = data[key]
      return 'type' in rule
        ? typeof v === 'number' && Number.isSafeInteger(v) && v >= rule.minimum && v <= rule.maximum
        : typeof v === 'string' && rule.includes(v)
    }))
  if (!matches) return false
  if (data.name !== 'query_roster' && data.name !== 'draft_broadcast') return true
  return Number(data.minGuests) <= Number(data.maxGuests) && (!data.checkedMinutes || data.arrival !== 'pending')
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
