import { expect, it, vi } from 'vitest'
import { executeSearch } from './service'
import { parseQuery } from './normalize'

const execute = vi.hoisted(() => vi.fn())
vi.mock('@/platform/db', () => ({ getDb: () => ({ execute }) }))

it('shows a check awaiting its amount without a dollar value and links to the original check', async () => {
  const row = { payee_name: 'Sample painter', check_date: '2026-11-12', entity: 'operating' }
  execute.mockResolvedValueOnce({ rows: [
    { ...row, id: 'blank', check_number: 8101, amount_cents: null, qb_status: 'awaiting_amount' },
    { ...row, id: 'recorded', check_number: 8102, amount_cents: 9750, qb_status: 'recorded' },
  ] })
  const response = await executeSearch(parseQuery('painter').parsed!, {
    authenticated: true, role: 'manager', categories: new Set(['checks']),
  })
  const { results } = response.groups[0]
  expect(results.find((r) => r.id === 'blank')).toMatchObject({
    href: '/checks/blank', subtitle: row.check_date, badge: 'Needs amount',
  })
  expect(results.find((r) => r.id === 'recorded')?.subtitle).toContain('$97.50')
})
