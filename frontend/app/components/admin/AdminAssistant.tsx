'use client'

import { useEffect, useRef, useState } from 'react'
import { assistantRequestBody, dashboardTotals, views, type ChatMessage, type RosterView } from '../../lib/assistant'
import type { Attendee, CheckinRecord } from '../../lib/types'

const starters = ['Give me a dramatic event briefing', 'Who hasn’t arrived?', 'Show the waitlist']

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
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [filter, setFilter] = useState<RosterView | null>(null)

  useEffect(() => () => request.current?.abort(), [])
  useEffect(() => {
    const log = transcript.current
    if (log) log.scrollTop = log.scrollHeight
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
    const next: ChatMessage[] = [...messages, { role: 'user', content: prompt.trim() }]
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
      setMessages([...next, { role: 'assistant', content: result.answer }])
      setFilter(result.filter)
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
      if (transcript.current) transcript.current.scrollTop = transcript.current.scrollHeight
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
          <button disabled={busy} onClick={() => { setMessages([]); setFilter(null); setError(''); setDraft('') }}
            className="text-xs font-bold disabled:opacity-50">Clear chat</button>
          <button onClick={() => dialog.current?.close()} aria-label="Close assistant" className="size-10 text-2xl">×</button>
        </header>
        <div ref={transcript} role="log" aria-label="Conversation" className="flex-1 space-y-3 overflow-y-auto p-4 text-sm">
          {!messages.length && !error && <>
            <p className="font-black">How can I help with this event?</p>
            <p>I can summarize the dashboard, draft a message or find registrations. You make changes using the usual controls.</p>
            {starters.map(text => <button key={text} onClick={() => ask(text)}
              className="block rounded-xl border-2 border-[#17120F] bg-white px-3 py-2 font-bold hover:bg-[#FFD51B]">{text}</button>)}
          </>}
          {messages.map((m, i) => <div key={i} className={`whitespace-pre-wrap break-words rounded-xl p-3 ${
            m.role === 'user' ? 'ml-8 bg-[#FFD51B]' : 'mr-4 bg-white'
          }`}>
            <strong className="block text-xs uppercase tracking-wider">{m.role === 'user' ? 'You' : 'Assistant'}</strong>
            {m.content}
          </div>)}
          {busy && <p role="status">Thinking…</p>}
          {error && <p role="alert" className="text-red-800">{error}</p>}
          {filter && !busy && !error && <button className="brand-action rounded-xl px-4 py-3 font-bold text-white break-words"
            onClick={() => { onReview(filter); dialog.current?.close() }}>
            Review · {views[filter.view]} {filter.search}
          </button>}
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
