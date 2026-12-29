'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import type { CheckView } from '@/apps/checks/types'
import CheckPrintPanel from '../CheckPrintPanel'
import { checkAmountLabel, parseCheckAmount } from '../check-amount'

const primary = 'w-full rounded-xl bg-blue-700 px-3 py-3 font-semibold text-white disabled:opacity-50'

export default function CheckDetailActions({ check }: { check: CheckView }) {
  const router = useRouter()
  const [saving, setSaving] = useState(false)
  const [refreshing, startRefresh] = useTransition()
  const busy = saving || refreshing
  const [error, setError] = useState<string | null>(null)
  const [amount, setAmount] = useState('')
  const [reviewCents, setReviewCents] = useState<number | null>(null)
  const waiting = check.amountDeferred && check.qbStatus === 'awaiting_amount' && check.amountCents === null
  const printed = check.printStatus === 'printed'
  const amountConflict = reviewCents !== null && check.amountCents !== null && reviewCents !== check.amountCents

  function review() {
    const cents = parseCheckAmount(amount)
    if (cents === null) return setError('Enter $0.01 to $100,000.00 with up to two decimal places.')
    setError(null)
    setReviewCents(cents)
  }

  // The amount endpoint fixes the amount on the original check. Once saved,
  // even a failed QuickBooks write can only be retried on that check, as-is.
  async function record(cents?: number) {
    if (busy) return
    setSaving(true)
    setError(null)
    try {
      const res = await fetch(`/api/checks/${check.id}/${cents === undefined ? 'retry-qb' : 'amount'}`, {
        method: 'POST',
        ...(cents === undefined ? {} : {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ amountCents: cents }),
        }),
      })
      const data = await res.json()
      if (!res.ok || !data.recorded) {
        const message = data.message || data.error || 'QuickBooks recording could not be confirmed.'
        setError(data.check?.amountDeferred && data.check.amountCents != null
          ? `The saved amount is ${checkAmountLabel(data.check.amountCents)}. ${message}`
          : message)
      }
    } catch {
      setError('Could not confirm the result. Check this page for the saved amount and retry here if needed.')
    } finally {
      // Refresh even on a timeout. The server may already have saved the amount.
      startRefresh(() => router.refresh())
      setSaving(false)
    }
  }

  return (
    <div className="mt-4 space-y-3 text-neutral-900">
      {waiting && !printed && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm">
          <p className="font-semibold">Check #{check.checkNumber} will print without an amount.</p>
          <p className="mt-1">Confirm the paper came out. Keep it secure and write the amount in numbers and words before signing.</p>
          <p className="mt-1">Come back to Checks to finish when you know the total. QuickBooks is waiting for the amount.</p>
        </div>
      )}
      {((waiting && !printed) || (!check.amountDeferred && check.qbStatus === 'recorded')) && (
        <CheckPrintPanel checkId={check.id} checkNumber={check.checkNumber} printStatus={check.printStatus} amountDeferred={check.amountDeferred} />
      )}
      {waiting && printed && (
        <section id="enter-amount" className="space-y-3 rounded-xl border border-neutral-200 bg-white p-4 shadow-sm">
          <h2 className="text-lg font-semibold">Enter amount for check #{check.checkNumber}</h2>
          {reviewCents === null ? (
            <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); review() }}>
              <p className="text-sm">Fill in both amount fields on the paper check before signing. Enter that same total here.</p>
              <label className="block font-medium" htmlFor="final-check-amount">Amount on the check ($)</label>
              <input id="final-check-amount" value={amount} inputMode="decimal" autoComplete="off"
                onChange={(e) => { setAmount(e.target.value); setError(null) }}
                className="w-full rounded-xl border border-neutral-400 bg-white px-3 py-2 text-2xl font-semibold tabular-nums text-neutral-900 focus:outline-2 focus:outline-blue-700" />
              <button className={primary} disabled={busy} type="submit">Review amount</button>
            </form>
          ) : (
            <>
              <div role="status" className="rounded-lg bg-neutral-100 p-3">
                <p className="text-2xl font-bold tabular-nums">{checkAmountLabel(reviewCents)}</p>
                <p className="font-medium">{check.payeeName}</p>
                <p className="text-sm">{check.bankLabel} · {check.checkDate}</p>
                {check.memo && <p className="text-sm">{check.memo}</p>}
              </div>
              <p className="text-sm">Check the amount against the paper. Saving locks the amount and records this check in QuickBooks. No second copy will print.</p>
              <button className={primary} disabled={busy} type="button" onClick={() => record(reviewCents)}>
                {busy ? 'Saving…' : `Record ${checkAmountLabel(reviewCents)} in QuickBooks`}
              </button>
              <button type="button" disabled={busy} onClick={() => { setReviewCents(null); setError(null) }}
                className="w-full rounded-xl border border-neutral-400 py-3 font-semibold">Edit amount</button>
            </>
          )}
        </section>
      )}
      {amountConflict && (
        <p role="alert" className="rounded-xl border border-red-300 bg-red-50 p-4 text-red-900">
          This check already has a different amount of {checkAmountLabel(check.amountCents)}.
          Your entry of {checkAmountLabel(reviewCents)} wasn’t applied. Verify the paper check before continuing.
        </p>
      )}
      {check.qbStatus === 'recorded' && check.amountDeferred && !amountConflict && (
        <p role="status" className="rounded-xl border border-emerald-300 bg-emerald-50 p-4 text-emerald-950">
          Recorded {checkAmountLabel(check.amountCents)} in QuickBooks for check #{check.checkNumber}. No second copy was sent.
        </p>
      )}
      {check.amountCents !== null && !amountConflict && ['pending', 'writing', 'failed'].includes(check.qbStatus) && (
        <>
          {check.amountDeferred && (
            <p className="text-sm">The amount is saved. Retry will use the same check number and amount without printing again.</p>
          )}
          <button disabled={busy} type="button" onClick={() => record()} className={primary}>
            {busy ? 'Retrying…' : 'Retry QuickBooks'}
          </button>
        </>
      )}
      {error && !amountConflict && check.qbStatus !== 'recorded' && <p role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-800">{error}</p>}
    </div>
  )
}
