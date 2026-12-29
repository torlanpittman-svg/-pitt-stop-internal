import type { CheckView } from '@/apps/checks/types'
import { checkAmountLabel } from './check-amount'

function nextStep(check: CheckView) {
  if (check.qbStatus === 'writing') return 'Check QuickBooks status'
  if (check.amountCents !== null) return 'Retry QuickBooks'
  if (check.printStatus === 'printed') return 'Enter amount'
  if (check.printStatus === 'submitted') return 'Confirm printing'
  return 'Open printer controls'
}

// Kept separate from the capped recent list so even older checks are easy to finish.
export default function UnfinishedChecks({ checks }: { checks: CheckView[] }) {
  if (!checks.length) return null
  return (
    <section aria-labelledby="unfinished-checks" className="mb-5 rounded-xl border border-amber-300 bg-amber-50 p-4 text-neutral-900">
      <h2 id="unfinished-checks" className="font-semibold">Checks to finish ({checks.length})</h2>
      <p className="mt-1 text-sm text-neutral-700">These checks still need an amount or QuickBooks confirmation.</p>
      <ul className="mt-2 max-h-72 divide-y divide-amber-200 overflow-y-auto">
        {checks.map((c) => (
          <li key={c.id}>
            <a href={`/checks/${c.id}`} className="block rounded-lg px-1 py-3 [overflow-wrap:anywhere] hover:bg-amber-100 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-700">
              <p className="font-semibold">#{c.checkNumber} · {c.payeeName}</p>
              <p className="text-sm text-neutral-700">{c.checkDate} · {c.categoryLabel}{c.memo ? ` · ${c.memo}` : ''}</p>
              <div className="mt-1 flex flex-wrap justify-between gap-x-3 gap-y-1 text-sm">
                <span className="font-medium">{checkAmountLabel(c.amountCents)}</span>
                <span className="font-semibold text-blue-800 underline">{nextStep(c)}</span>
              </div>
            </a>
          </li>
        ))}
      </ul>
    </section>
  )
}
