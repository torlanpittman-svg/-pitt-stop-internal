'use client'

/**
 * Dealer invoice status + safe retry for an existing Work Board job (manager/admin).
 * Reads GET /api/dealer-checkin/attach (none|pending|queued|linked|failed) and, when
 * not yet linked, offers a one-tap Attach/Retry that POSTs to the same route. The
 * server checks stock history and requires approval for a repeat. Never emails the invoice.
 */
import { useState, useEffect, useCallback } from 'react'

import CheckInProgress from '@/app/dealer-check-in/CheckInProgress'
import RepeatApproval, { type RepeatDecision } from '@/app/dealer-check-in/RepeatApproval'
import type { InvoiceLinkStatus as Status } from '@/apps/dealer-checkin/attach-rules'

const VIEW: Record<Status, { label: string; cls: string }> = {
  needs_review: { label: 'Needs review', cls: 'text-amber-200 border-amber-700 bg-amber-900/30' },
  no_charge: { label: 'No-charge redo', cls: 'text-sky-200 border-sky-700 bg-sky-900/30' },
  linked:  { label: 'Invoiced',     cls: 'text-green-300 border-green-700 bg-green-900/30' },
  pending: { label: 'Not invoiced', cls: 'text-amber-300 border-amber-700 bg-amber-900/20' },
  none:    { label: 'Not invoiced', cls: 'text-amber-300 border-amber-700 bg-amber-900/20' },
  queued:  { label: 'Queued',       cls: 'text-amber-300 border-amber-700 bg-amber-900/20' },
  failed:  { label: 'Failed',       cls: 'text-red-300 border-red-700 bg-red-900/20' },
}

export default function DealerInvoicePanel({ orderId }: { orderId: string }) {
  const [status, setStatus] = useState<Status | null>(null)
  const [invoiceNumber, setInvoiceNumber] = useState<string | null>(null)
  const [approval, setApproval] = useState<{ manager: string; dealerContact: string } | null>(null)
  const [repeat, setRepeat] = useState<{ dealerId: string; dealer: string; stock: string; rate: number; reason: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    try {
      const res = await fetch(`/api/dealer-checkin/attach?orderId=${orderId}`)
      if (!res.ok) return
      const d = await res.json()
      setStatus(d.status as Status)
      setInvoiceNumber(d.invoiceNumber ?? null)
      setApproval(d.repeatApproval ?? null)
    } catch { /* leave prior state */ }
  }, [orderId])

  useEffect(() => {
    const timer = setTimeout(refresh, 0)
    return () => clearTimeout(timer)
  }, [refresh])

  const run = useCallback(async (approval?: RepeatDecision) => {
    if (busy) return
    setBusy(true); setErr(null); setMsg(null)
    try {
      const res = await fetch('/api/dealer-checkin/attach', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-QB-Write-Approved': 'true' },
        body: JSON.stringify({
          serviceOrderId: orderId, ...approval,
          ...(approval && repeat && { dealershipId: repeat.dealerId, stockNumber: repeat.stock, reviewedRate: repeat.rate }),
        }),
      })
      const d = await res.json()
      if (d.outcome === 'duplicate' && d.duplicate) {
        setRepeat({ dealerId: d.dealership.id, dealer: d.dealership.name, stock: d.stockNumber, rate: d.lineAmount, reason: d.duplicate.reason })
      } else if (d.ok) {
        setRepeat(null)
        const verb = d.action === 'appended' ? 'added to' : d.action === 'created' ? 'created on' : d.action === 'recovered' ? 'recovered on' : 'linked to'
        setMsg(`Invoice ${d.invoiceNumber ? `#${d.invoiceNumber}` : ''} ${verb} QuickBooks.`)
      } else {
        if (d.outcome === 'error') setRepeat(null)
        setErr(d.error || `Could not invoice (${d.outcome}).`)
      }
    } catch {
      setErr('QuickBooks unreachable — the job is safe. Tap Retry.')
    } finally {
      setBusy(false)
      void refresh()
    }
  }, [busy, orderId, refresh, repeat])

  if (status === null) return null
  const v = VIEW[status]
  const canWrite = status !== 'linked' && status !== 'no_charge'
  const retry = status === 'failed' || status === 'queued'

  return (
    <div className="px-6 mb-6">
      <div className="flex items-center justify-between mb-2">
        <h2 className="text-gray-500 text-xs font-semibold uppercase tracking-wider">Dealer invoice</h2>
        <span className={`text-[11px] font-bold px-2 py-0.5 rounded-md border ${v.cls}`}>
          {v.label}{status === 'linked' && invoiceNumber ? ` · #${invoiceNumber}` : ''}
        </span>
      </div>

      {status === 'needs_review' && <p className="my-2 text-amber-100">Check QuickBooks for this visit before billing again.</p>}
      {canWrite && repeat && !busy && (
        <div className="space-y-3">
          <div role="alert" className="rounded-xl border border-amber-700 p-3 text-amber-100">
            <p className="font-bold">Stock number seen before</p>
            <p>{repeat.reason}</p>
          </div>
          <RepeatApproval stock={repeat.stock} rate={repeat.rate} dealer={repeat.dealer}
            allowRedo={false} onDecide={run} />
          <button type="button" className="w-full h-12 text-gray-200" onClick={() => { setRepeat(null); setErr(null) }}>
            Cancel billing
          </button>
        </div>
      )}
      {busy && (
        <div className="flex min-h-12 items-center justify-center rounded-2xl bg-gray-900 px-3 py-2">
          <CheckInProgress compact label="Checking dealer invoice…" />
        </div>
      )}
      {canWrite && !repeat && !busy && (
        <button onClick={() => void run()}
          className="w-full h-12 rounded-2xl bg-white text-black text-base font-bold active:bg-gray-200">
          {status === 'needs_review' ? 'Check invoice status' : retry ? 'Retry invoice' : 'Attach invoice to QuickBooks'}
        </button>
      )}

      {approval && (
        <p className="mt-2 text-sm text-gray-200 break-words">
          Repeat charge approved by {approval.manager} · Dealer contact {approval.dealerContact}
        </p>
      )}
      {msg && <p className="mt-2 text-green-300 text-sm">{msg}</p>}
      {err && <p role="alert" className="mt-2 text-red-400 text-sm">{err}</p>}
    </div>
  )
}
