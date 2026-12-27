'use client'

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { assistantRequestBody, dashboardTotals, reviewLabel, type ChatMessage, type RosterView } from '../../lib/assistant'
import { runReport, type Report } from '../../lib/assistantReports'
import type { Attendee, CheckinRecord } from '../../lib/types'

type Turn = ChatMessage & { report?: Report; filter?: RosterView }
const starters = [
  'Are we ready for this event?', 'Who paid but hasn’t arrived?', 'What if we add 5 seats?',
  'Show registration insights for the last 24 hours', 'Audit outstanding payments', 'Summarize drink choices',
  'How fast are people checking in?', 'Compare turnout with the previous event', 'Find possible duplicate names',
  'Draft an English and Japanese reminder for unpaid groups without proof',
]

export function AdminAssistant({ adminKey, eventName, attendees, checkins, onReview }: {
  adminKey: string
  eventName: string
  attendees: Attendee[]
  checkins: Record<string, CheckinRecord>
  onReview: (filter: RosterView) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const transcript = useRef<HTMLDivElement>(null)
  const composer = useRef<HTMLTextAreaElement>(null)
  const request = useRef<AbortController | null>(null)
  const latest = useRef({ attendees, checkins })
  const [messages, setMessages] = useState<Turn[]>([])
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  // A poll can replace both inputs while a reply is in flight.
  useLayoutEffect(() => { latest.current = { attendees, checkins } }, [attendees, checkins])
  useEffect(() => () => request.current?.abort(), [])
  useEffect(() => {
    const log = transcript.current
    if (log) log.scrollTop = messages.length ? log.scrollHeight : 0
    if (!busy && dialog.current?.open) composer.current?.focus()
  }, [messages, busy, error])

  function stop() {
    const last = messages.at(-1)
    if (!request.current || last?.role !== 'user') return
    request.current.abort()
    request.current = null
    setMessages(messages.slice(0, -1))
    setDraft(last.content)
    setBusy(false)
  }

  async function ask(prompt: string) {
    if (request.current || !prompt.trim()) return
    const controller = new AbortController()
    request.current = controller
    const next: Turn[] = [...messages, { role: 'user', content: prompt.trim() }]
    setMessages(next)
    setDraft('')
    setError('')
    setBusy(true)
    try {
      const response = await fetch('/api/assistant', {
        method: 'POST', signal: controller.signal,
        headers: { Authorization: `Bearer ${adminKey}`, 'Content-Type': 'application/json' },
        body: assistantRequestBody(eventName, dashboardTotals(attendees, checkins), next),
      })
      const result = await response.json()
      if (controller.signal.aborted) return
      if (!response.ok || typeof result?.answer !== 'string') {
        setError(result?.error || 'No reply received. Please try again.')
        setMessages(messages)
        setDraft(prompt)
        return
      }
      const report = result.context
        ? runReport(result.context, latest.current.attendees, latest.current.checkins, result.search)
        : undefined
      setMessages([...next, { role: 'assistant', content: result.answer, report, filter: result.filter }])
    } catch {
      if (!controller.signal.aborted) {
        setError('Connection lost. Your message is ready to retry.')
        setMessages(messages)
        setDraft(prompt)
      }
    } finally {
      if (request.current === controller) {
        request.current = null
        setBusy(false)
      }
    }
  }

  return <>
    <button type="button" aria-haspopup="dialog" onClick={() => {
      dialog.current?.showModal()
      composer.current?.focus()
      if (transcript.current && messages.length) transcript.current.scrollTop = transcript.current.scrollHeight
    }}
      className="brand-action-alt min-h-11 rounded-xl px-4 text-xs font-black uppercase tracking-widest cursor-pointer">
      ✦ Assistant
    </button>
    <dialog ref={dialog} aria-label="Event assistant"
      className="m-auto w-full max-w-lg rounded-2xl border-2 border-[#17120F] bg-[#FFF8D8] text-left text-[#23110D] backdrop:bg-black/50">
      <div className="flex h-[min(42rem,90dvh)] flex-col">
        <header className="flex items-center gap-3 bg-[#17120F] p-4 text-white">
          <div className="min-w-0 flex-1">
            <h2 className="font-black text-[#FFD51B]">✦ Event assistant</h2>
            <p className="truncate text-xs">{eventName}</p>
          </div>
          <button disabled={busy} onClick={() => { setMessages([]); setError(''); setDraft('') }}
            className="text-xs font-bold disabled:opacity-50">Clear chat</button>
          <button onClick={() => dialog.current?.close()} aria-label="Close assistant" className="size-10 text-2xl">×</button>
        </header>
        <div ref={transcript} role="log" aria-label="Conversation" className="flex-1 space-y-3 overflow-y-auto p-4 text-sm">
          {!messages.length && !error && <>
            <p className="font-black">How can I help with this event?</p>
            <p>Run a report or draft a message. You control all changes.</p>
            <div className="grid gap-2 sm:grid-cols-2">{starters.map(text => <button key={text} onClick={() => ask(text)}
              className="rounded-xl border-2 border-[#17120F] bg-white px-3 py-2 text-left font-bold hover:bg-[#FFD51B]">{text}</button>)}</div>
          </>}
          {messages.map((m, i) => <div key={i} className={`whitespace-pre-wrap break-words rounded-xl p-3 ${
            m.role === 'user' ? 'ml-8 bg-[#FFD51B]' : 'mr-4 bg-white'
          }`}>
            <strong className="block text-xs uppercase tracking-wider">{m.role === 'user' ? 'You' : 'Assistant'}</strong>
            {m.report?.draft ? <p className="my-2 select-all border-l-4 border-[#FFD51B] pl-2">{m.content}</p> : m.content}
            {m.report && <section className="mt-3 rounded-lg bg-[#FFF8D8] p-3">
              <h3 className="font-black">{m.report.title}</h3>
              <dl className="divide-y divide-black/10">
                {m.report.lines.map(([label, value], index) => <div key={index} className="flex justify-between gap-3 py-1">
                  <dt className="min-w-0">{label}</dt><dd className="text-right font-bold tabular-nums">{value}</dd>
                </div>)}
              </dl>
              {m.report.note && <p className="mt-2 text-xs">{m.report.note}</p>}
            </section>}
            {(m.report?.reviews ?? (m.filter ? [m.filter] : [])).map(filter =>
              <button key={reviewLabel(filter)} disabled={busy}
                className="brand-action mt-2 block rounded-xl px-3 py-2 text-left text-xs font-bold text-white break-words"
                onClick={() => { onReview(filter); dialog.current?.close() }}>
                Review · {reviewLabel(filter)}
              </button>)}
          </div>)}
          {busy && <p role="status">Thinking…</p>}
          {error && <p role="alert" className="text-red-800">{error}</p>}
        </div>
        <form className="border-t-2 border-[#17120F]/15 p-4" onSubmit={e => { e.preventDefault(); ask(draft) }}>
          <p className="mb-2 text-xs">OpenAI checks each message for event relevance. Replies use up to 7 messages and event stats. Keep private details out of chat.</p>
          <div className="flex items-end gap-2">
            <textarea ref={composer} aria-label="Message assistant" placeholder="Ask about this event…" maxLength={1500}
              rows={2} className="min-w-0 flex-1 resize-none rounded-xl border-2 border-[#17120F] bg-white px-3 py-2"
              value={draft} onChange={e => setDraft(e.target.value)} readOnly={busy}
              onKeyDown={e => {
                if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return
                e.preventDefault()
                if (!e.repeat) ask(draft)
              }} />
            {busy
              ? <button key="stop" type="button" onClick={stop} className="brand-action-alt min-h-11 rounded-xl px-4 font-black">Stop</button>
              : <button key="send" type="submit" disabled={!draft.trim()} className="brand-action min-h-11 rounded-xl px-4 font-black text-white disabled:opacity-50">Send</button>}
          </div>
        </form>
      </div>
    </dialog>
  </>
}
