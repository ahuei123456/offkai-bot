'use client'
import { useCallback, useState } from 'react'
import { AdminAssistant } from '../components/admin/AdminAssistant'
import { matchesView, views, type RosterView } from '../lib/assistant'
import { useAdminData } from '../hooks/useAdminData'
import { useScanner } from '../hooks/useScanner'
import { AdminLogin } from '../components/admin/AdminLogin'
import { StatHeader } from '../components/admin/StatHeader'
import { FilterBar } from '../components/admin/FilterBar'
import { AttendeeRow } from '../components/admin/AttendeeRow'
import { WaitlistList } from '../components/admin/WaitlistList'
import { ScanPopup } from '../components/admin/ScanPopup'

export default function AdminPage() {
  const data = useAdminData()
  const [review, setReview] = useState<RosterView | null>(null)
  const scanner = useScanner({
    adminKey: data.key,
    selectedEvent: data.selectedEvent,
    eventName: data.eventName,
    attendees: data.attendees,
    onCheckedIn: data.applyScanCheckin,
  })

  // Switching events clears both the sticky rows (data) and any open scan popup.
  const changeEvent = useCallback((next: string) => {
    setReview(null)
    data.changeEvent(next)
    scanner.clearResult()
  }, [data, scanner])

  if (!data.authed) {
    return (
      <AdminLogin
        keyInput={data.keyInput}
        setKeyInput={data.setKeyInput}
        loginError={data.loginError}
        onLogin={data.handleLogin}
      />
    )
  }

  const matches = review && data.attendees.filter(a => matchesView(a, data.checkins, review))
  const attending = matches ? matches.filter(a => a.status === 'attending') : data.filtered
  const waiting = matches ? matches.filter(a => a.status === 'waitlist') : data.waitlist
  return (
    <main className="brand-bg min-h-dvh w-full max-w-6xl mx-auto text-[#23110D] pb-12">
      <StatHeader
        eventName={data.eventName}
        events={data.events}
        selectedEvent={data.selectedEvent}
        onChangeEvent={changeEvent}
        pendingCount={data.pendingCount}
        checkedInCount={data.checkedInCount}
        attendingCount={data.attendingCount}
        waitlistCount={data.waitlistCount}
        scanning={scanner.scanning}
        onToggleScan={scanner.scanning ? scanner.stopScanner : scanner.startScanner}
        assistant={data.assistantEnabled && data.eventName && data.eventName === data.selectedEvent && !scanner.scanning &&
          <AdminAssistant key={data.eventName} adminKey={data.key} eventName={data.eventName}
            attendees={data.attendees} checkins={data.checkins} onReview={setReview} />}
      />

      {review ? <div className="flex items-center justify-between gap-3 p-4 text-sm font-black">
        <span className="break-words">{views[review.view]} {review.search} · {matches?.length} registrations</span>
        <button className="brand-action-alt shrink-0 rounded-xl px-3 py-2" onClick={() => setReview(null)}>Back to roster</button>
      </div> : <FilterBar
        filter={data.filter}
        onChangeFilter={data.changeFilter}
        search={data.search}
        onSearch={data.setSearch}
      />}

      <div className="p-4 space-y-4 lg:p-6">
        {data.actionWarnings.map((warning, index) => <p key={index} role="status" className="brand-card rounded-xl p-3 text-sm">{warning}</p>)}
        {/* Scanner — div is always mounted so html5-qrcode can attach to it. */}
        <div className={`brand-card rounded-2xl overflow-hidden ${scanner.scanning ? '' : 'hidden'}`}>
          <div id={scanner.scannerDivId} className="w-full" />
        </div>

        <div className="space-y-2">
          {attending.map(a => (
            <AttendeeRow
              key={`${data.eventName}:${a.user_id}:${a.registration_timestamp ?? 'none'}`}
              attendee={a}
              adminKey={data.key} eventName={data.eventName} onPayment={data.updatePayment}
              onRemove={data.removeRegistration}
              onSaveNames={data.saveAttendeeNames}
              checkin={data.checkins[a.user_id]}
              onCheckin={data.manualCheckin}
              onCheckout={data.manualCheckout}
            />
          ))}
          {attending.length === 0 && !(review && waiting.length) && (
            <p className="text-center text-sm font-black text-[#8B2D1F] py-8">No attendees found</p>
          )}
        </div>

        {(review || (data.filter === 'all' && !data.search)) && <WaitlistList waitlist={waiting} adminKey={data.key} eventName={data.eventName} onPayment={data.updatePayment} onRemove={data.removeRegistration} onPromote={data.promoteRegistration} />}
      </div>

      {scanner.scanResult && (
        <ScanPopup result={scanner.scanResult} popupMsLeft={scanner.popupMsLeft} onDismiss={scanner.dismissPopup} />
      )}
    </main>
  )
}
