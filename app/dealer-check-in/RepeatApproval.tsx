'use client'

import { useState } from 'react'

export type RepeatDecision = { managerPin: string; dealerContact: string } | { noCharge: true }

/** Only mounted for the current stock, dealership and price. The PIN lives in the form until submit. */
export default function RepeatApproval({ dealer, stock, rate, allowRedo = true, onDecide }: {
  dealer: string
  stock: string
  rate: number | null
  allowRedo?: boolean
  onDecide: (decision: RepeatDecision) => void
}) {
  const [choice, setChoice] = useState<'paid' | 'redo' | null>(null)
  return (
    <div className="space-y-3">
      {choice === null && (
        <>
          <button type="button" onClick={() => setChoice('paid')}
            className="w-full min-h-14 rounded-2xl bg-amber-300 text-gray-950 font-bold px-4 py-3">
            Get manager approval to bill again
          </button>
          {allowRedo && <button type="button" onClick={() => setChoice('redo')}
            className="w-full min-h-14 rounded-2xl border border-gray-600 text-white font-semibold">
            No-charge redo
          </button>}
        </>
      )}
      {choice === 'paid' && (
        <form autoComplete="off" className="space-y-4 rounded-2xl border border-amber-700 p-4"
          onSubmit={(event) => {
            event.preventDefault()
            const form = event.currentTarget
            const data = new FormData(form)
            const managerPin = String(data.get('managerPin') ?? '')
            const dealerContact = String(data.get('dealerContact') ?? '').trim()
            form.reset()
            onDecide({ managerPin, dealerContact })
          }}>
          <div>
            <h3 className="font-bold text-lg">Approve a second charge</h3>
            <p className="text-gray-200 break-words">{dealer} · #{stock}</p>
            <p className="text-sm text-gray-300 mt-1">Confirm the dealer agreed to pay again. This approval applies to this visit only.</p>
          </div>
          <label className="block font-semibold">Who approved it at the dealership?
            <input required name="dealerContact" maxLength={100} pattern=".*\S.*" autoComplete="off"
              placeholder="Name of dealer contact"
              className="mt-2 block w-full min-h-12 rounded-xl bg-gray-900 border border-gray-600 px-3 text-base" />
          </label>
          <label className="block font-semibold">Manager PIN
            <input required name="managerPin" type="password" autoComplete="new-password" inputMode="numeric"
              pattern="[0-9]{4,8}" minLength={4} maxLength={8} placeholder="Individual PIN"
              className="mt-2 block w-full min-h-12 rounded-xl bg-gray-900 border border-gray-600 px-3 text-base" />
          </label>
          <button type="submit" disabled={rate === null}
            className="min-h-14 w-full px-3 py-3 rounded-xl bg-amber-300 text-gray-950 font-bold disabled:opacity-60">
            {rate === null ? 'Enter a valid price above' : `Approve and bill $${rate.toFixed(2)}`}
          </button>
        </form>
      )}
      {choice === 'redo' && (
        <div className="rounded-2xl border border-gray-600 p-4 space-y-3">
          <p className="break-words">Add #{stock} to the Work Board for $0. This redo will never be sent to QuickBooks.</p>
          <button type="button" className="min-h-14 w-full rounded-xl bg-white text-gray-950 font-bold"
            onClick={() => onDecide({ noCharge: true })}>Confirm no-charge redo</button>
        </div>
      )}
      {choice && (
        <button type="button" onClick={() => setChoice(null)}
          className="min-h-12 w-full rounded-xl border border-gray-600 text-gray-200">Back to options</button>
      )}
    </div>
  )
}
