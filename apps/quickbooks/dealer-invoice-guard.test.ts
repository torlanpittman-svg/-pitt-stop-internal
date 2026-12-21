import { describe, it, expect, vi, beforeEach } from 'vitest'
import { qbApiRequest, queryQBO } from './client'
import { appendDealerLine, createDealerInvoice } from './invoice-write'

vi.mock('./client', () => ({ qbApiRequest: vi.fn(), queryQBO: vi.fn() }))
const post = vi.mocked(qbApiRequest)
const invoice = { Id: '44', CustomerRef: { value: '11' }, DocNumber: '123', SyncToken: '7', Balance: 200, Line: [] }
const line = { amount: 175, description: 'Demo Vehicle #K00120', serviceDate: '2026-12-01' }
const params = { requestId: 'dealer-unique-visit', itemId: 'detail', line, customerId: '11', billEmail: 'buyer@example.test' }
const append = { ...params, invoiceId: '44', expectedSyncToken: '7' }

describe('dealer invoice writes', () => {
  beforeEach(() => {
    post.mockReset().mockResolvedValue({ Invoice: invoice })
    vi.mocked(queryQBO).mockResolvedValue({ Invoice: [] })
  })
  it('keys both write paths by visit and keeps the confirmed customer, line, price and email', async () => {
    await createDealerInvoice(params)
    await appendDealerLine(append)
    const writes = post.mock.calls.map(([request]) => request).filter(r => r.method === 'POST')
    expect(writes).toHaveLength(2)
    for (const write of writes) {
      expect(write.query).toEqual({ requestid: params.requestId })
      expect(write.body).toMatchObject({
        CustomerRef: { value: '11' }, BillEmail: { Address: params.billEmail },
        Line: [{ Description: line.description, Amount: 175, SalesItemLineDetail: { Qty: 1, UnitPrice: 175, ServiceDate: line.serviceDate } }],
      })
    }
  })
  it.each([{ SyncToken: '8' }, { CustomerRef: { value: '12' } }, { EmailStatus: 'EmailSent' }, { Balance: 0 }])(
    'does not append to a changed invoice %j', async (change) => {
      post.mockResolvedValueOnce({ Invoice: { ...invoice, ...change } })
      await expect(appendDealerLine(append)).rejects.toThrow()
      expect(post).toHaveBeenCalledTimes(1)
    })
})
