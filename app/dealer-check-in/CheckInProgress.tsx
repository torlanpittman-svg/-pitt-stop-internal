'use client'

import { useEffect, useState } from 'react'

/** Seconds of waiting before the elapsed count and the "Still working" note appear. */
const SLOW_AFTER_SECONDS = 5

/**
 * Show the current operation and elapsed time during a wait of unknown length.
 *
 * The count restarts whenever the component remounts, so give it a `key` per distinct operation.
 * `compact` is the inline form for a dark panel; the default is the larger centered form.
 */
export default function CheckInProgress({ label, compact = false }: { label: string; compact?: boolean }) {
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    const started = Date.now()
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 1000)
    return () => clearInterval(timer)
  }, [])
  const slow = seconds >= SLOW_AFTER_SECONDS

  const spinner = (
    <span aria-hidden="true"
      className={`shrink-0 rounded-full border-white/30 border-t-white motion-safe:animate-spin ${compact ? 'h-5 w-5 border-2' : 'h-12 w-12 border-4'}`} />
  )
  // Keep the timer outside the live region so screen readers announce the status only once.
  const elapsed = slow && (
    <span aria-hidden="true" className={`tabular-nums text-gray-300 ${compact ? 'text-sm' : 'text-base'}`}>{seconds}s</span>
  )

  if (compact) {
    return (
      <div className="flex max-w-xs items-center gap-3 text-white">
        {spinner}
        <p role="status" className="min-w-0 flex-1 text-base font-semibold">
          {label}
          {slow && <span className="block text-sm font-normal text-gray-300">Still working — please wait.</span>}
        </p>
        {elapsed}
      </div>
    )
  }
  return (
    <div className="flex flex-col items-center gap-4 px-6 text-center text-white">
      {spinner}
      <div role="status">
        <p className="text-xl font-semibold">{label}</p>
        {slow && <p className="mt-1 text-base text-gray-300">Still working — please wait.</p>}
      </div>
      {elapsed}
    </div>
  )
}
