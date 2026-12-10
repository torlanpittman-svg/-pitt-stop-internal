import { vi, describe, it, expect, beforeEach } from 'vitest'

// Vehicle correction → one dealer invoice line's Description. No real QuickBooks.
vi.mock('./client', () => ({
  qbApiRequest: vi.fn(),
  queryQBO: vi.fn(),
  qboEscape: (s: string) => s.replace(/'/g, "\\'"),
}))

import { qbApiRequest, queryQBO } from './client'
import { updateDealerLineByDescription } from './invoice-write'

const mockReq = qbApiRequest as unknown as ReturnType<typeof vi.fn>
const mockQuery = queryQBO as unknown as ReturnType<typeof vi.fn>
const line = (id: string, description: string) => ({ Id: id, DetailType: 'SalesItemLineDetail', Amount: 200, Description: description })
const subtotal = { DetailType: 'SubTotalLineDetail', Amount: 400 }
const invoice = (lines: unknown[]) => ({ Id: '24817', DocNumber: '100995', SyncToken: '0', Line: lines })

beforeEach(() => {
  mockReq.mockReset(); mockQuery.mockReset()
  mockReq.mockImplementation(async ({ body }: { body: unknown }) => ({ Invoice: body }))
})

describe('updateDealerLineByDescription — line identified by its #STOCK token', () => {
  it('rewrites only the one matching line; amounts and other lines are untouched', async () => {
    mockQuery.mockResolvedValue({ Invoice: [invoice([line('1', '2020 Subaru Outback Other #W129792'), line('2', '2023 Kia Sorento White #K240149'), subtotal])] })
    const r = await updateDealerLineByDescription({ invoiceNumber: '100995', stockToken: '#W129792', description: '2020 Subaru Outback Other #K129792' })
    expect(r).toMatchObject({ ok: true, invoiceNumber: '100995' })
    expect(mockReq).toHaveBeenCalledTimes(1)
    expect(mockReq.mock.calls[0][0].body.Line).toEqual([
      line('1', '2020 Subaru Outback Other #K129792'), line('2', '2023 Kia Sorento White #K240149'), subtotal,
    ])
  })
  it('no line carries the token → nothing written', async () => {
    mockQuery.mockResolvedValue({ Invoice: [invoice([line('1', '2023 Kia Sorento White #K240149')])] })
    const r = await updateDealerLineByDescription({ invoiceNumber: '100995', stockToken: '#W129792', description: 'x' })
    expect(r).toMatchObject({ ok: false, reason: 'line_not_found' })
    expect(mockReq).not.toHaveBeenCalled()
  })
  it('two lines carry the token → nothing written', async () => {
    mockQuery.mockResolvedValue({ Invoice: [invoice([line('1', 'Outback #W129792'), line('2', 'Outback White #W129792')])] })
    const r = await updateDealerLineByDescription({ invoiceNumber: '100995', stockToken: '#W129792', description: 'x' })
    expect(r).toMatchObject({ ok: false, reason: 'line_not_found' })
    expect(mockReq).not.toHaveBeenCalled()
  })
  it('a longer stock is not a match (#W12 vs #W129792)', async () => {
    mockQuery.mockResolvedValue({ Invoice: [invoice([line('1', 'Outback #W129792')])] })
    const r = await updateDealerLineByDescription({ invoiceNumber: '100995', stockToken: '#W12', description: 'x' })
    expect(r.ok).toBe(false)
    expect(mockReq).not.toHaveBeenCalled()
  })
  it('neither a line id nor a token → nothing written', async () => {
    mockQuery.mockResolvedValue({ Invoice: [invoice([line('1', 'Outback #W129792')])] })
    const r = await updateDealerLineByDescription({ invoiceNumber: '100995', lineId: null, stockToken: null, description: 'x' })
    expect(r).toMatchObject({ ok: false, reason: 'line_not_found' })
    expect(mockReq).not.toHaveBeenCalled()
  })
})

describe('updateDealerLineByDescription — stored line id still wins', () => {
  it('uses the line id and ignores the token', async () => {
    mockQuery.mockResolvedValue({ Invoice: [invoice([line('1', 'Outback #W129792'), line('2', 'Sorento #K240149')])] })
    const r = await updateDealerLineByDescription({ invoiceNumber: '100995', lineId: '2', stockToken: '#W129792', description: 'Sorento Black #K240149' })
    expect(r.ok).toBe(true)
    expect(mockReq.mock.calls[0][0].body.Line).toEqual([line('1', 'Outback #W129792'), line('2', 'Sorento Black #K240149')])
  })
  it('unknown line id → nothing written', async () => {
    mockQuery.mockResolvedValue({ Invoice: [invoice([line('1', 'Outback #W129792')])] })
    const r = await updateDealerLineByDescription({ invoiceNumber: '100995', lineId: '9', description: 'x' })
    expect(r).toMatchObject({ ok: false, reason: 'line_not_found' })
    expect(mockReq).not.toHaveBeenCalled()
  })
  it('DocNumber that does not resolve to exactly one invoice → nothing written', async () => {
    mockQuery.mockResolvedValue({ Invoice: [] })
    const r = await updateDealerLineByDescription({ invoiceNumber: '100995', stockToken: '#W129792', description: 'x' })
    expect(r).toMatchObject({ ok: false, reason: 'invoice_not_found' })
    expect(mockReq).not.toHaveBeenCalled()
  })
})
