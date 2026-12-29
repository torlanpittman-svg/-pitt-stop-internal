import { describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { CheckView } from '@/apps/checks/types'
import { getCheckView } from '@/apps/checks/db'
import CheckDetailActions from './[id]/CheckDetailActions'
import CheckPrintPage from './print/page'
import UnfinishedChecks from './UnfinishedChecks'
import WriteCheckFlow from './WriteCheckFlow'
import { CHECK_CATEGORIES } from '@/apps/checks/types'

vi.mock('@/app/components/GlobalSearch', () => ({ default: () => null }))

vi.mock('next/navigation', () => ({
  useRouter: () => ({}),
  redirect: (url: string) => { throw new Error(`redirect ${url}`) },
}))
vi.mock('@/apps/checks/authz', () => ({ managerActor: async () => ({ name: 'Manager' }) }))
vi.mock('@/apps/checks/db', () => ({ getCheckView: vi.fn() }))
vi.mock('@/apps/checks/config', () => ({ getCheckConfig: async () => ({ layout: {} }) }))
vi.mock('@/apps/checks/template-server', () => ({ assembleCheckTemplate: vi.fn() }))

const deferred: CheckView = {
  id: 'test-id', checkNumber: 100, bankKey: 'operating', bankLabel: 'Test bank', payeeName: 'Sample Painter',
  amountCents: null, amountDeferred: true, memo: 'Paint', category: 'customer_job', categoryLabel: 'Customer Vehicle',
  entity: 'operating', linkedJobId: 'test-job', linkedVehicleId: null, checkDate: '2026-12-29',
  qboTxnId: null, qboDocNumber: null, qbStatus: 'awaiting_amount', qbError: null,
  printStatus: 'submitted', printedAt: null, reprintCount: 0, actorName: 'Manager', createdAt: '2026-12-29',
}
const actions = (changes: Partial<CheckView>) =>
  renderToStaticMarkup(<CheckDetailActions check={{ ...deferred, ...changes }} />)

describe('Amount-later check controls', () => {
  it('starts in normal mode and offers an explicit labeled choice with the unfinished list', () => {
    const form = renderToStaticMarkup(<WriteCheckFlow actorName="Test" enabled liveEnabled blankStock
      categories={CHECK_CATEGORIES.map(c => ({ ...c, linksJob: c.key === 'customer_job', linksVehicle: c.key === 'auto_sales' }))}
      banks={{
        operating: { key: 'operating', label: 'Test checking', qboAccountId: '31' },
        auto_sales: { key: 'auto_sales', label: 'Test inventory', qboAccountId: '48' },
      }}
      readiness={{ ready: true, enabled: true, operatingBankConfigured: true, autoSalesBankConfigured: true, missingCategoryAccounts: [] }}
      recent={[]} unfinished={[deferred]} nextNumbers={{ operating: 101, auto_sales: null }} />)
    expect(form).toContain('Enter amount later')
    expect(form).toContain('aria-describedby="amount-later-hint"')
    expect(form).not.toMatch(/<input[^>]*checked=/)
    expect(form).toContain('Checks to finish (1)')
    expect(form).toContain('Confirm printing')
    expect(form).toContain('Review check')
  })

  it('waits for paper confirmation before accepting an amount', () => {
    const submitted = actions({})
    expect(submitted).toContain('Checking printer status')
    expect(submitted).not.toMatch(/Review amount|Retry QuickBooks/)
    const printed = actions({ printStatus: 'printed' })
    expect(printed).toContain('Review amount')
    expect(printed).not.toMatch(/Checking printer status|Retry QuickBooks/)
  })

  it('offers only accounting retry after the amount has been fixed', () => {
    const failed = actions({ printStatus: 'printed', amountCents: 4299, qbStatus: 'failed' })
    expect(failed).toContain('Retry QuickBooks')
    expect(failed).not.toMatch(/Checking printer status|Review amount/)
  })

  it('shows the recorded total and keeps ordinary printing separate', () => {
    const recorded = { printStatus: 'printed', amountCents: 4299, qbStatus: 'recorded' } as const
    expect(actions(recorded)).toContain('Recorded $42.99 in QuickBooks')
    expect(actions(recorded)).not.toMatch(/Checking printer status|Retry QuickBooks|Review amount/)
    expect(actions({ ...recorded, amountDeferred: false })).toContain('Checking printer status')
  })

  it('links to the original unfinished check without showing a zero payment', () => {
    const list = renderToStaticMarkup(<UnfinishedChecks checks={[deferred]} />)
    expect(list).toContain('href="/checks/test-id"')
    expect(list).toContain('Amount pending')
    expect(list).not.toContain('$0.00')
  })

  it.each([deferred, { ...deferred, amountCents: 4299, qbStatus: 'recorded' as const }])(
    'redirects a direct browser print request even when $qbStatus', async (check) => {
      vi.mocked(getCheckView).mockResolvedValueOnce(check)
      await expect(CheckPrintPage({ searchParams: Promise.resolve({ id: check.id }) }))
        .rejects.toThrow('redirect /checks/test-id')
    },
  )
})
