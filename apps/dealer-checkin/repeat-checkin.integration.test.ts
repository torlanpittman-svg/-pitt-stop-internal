/**
 * Repeat-stock approval through the REAL check-in service, claim SQL, audit trail and queue retry,
 * against an in-process Postgres (PGlite) built from the dealer_scans migrations. Only the outside
 * world is faked: QuickBooks reads/writes, the Work Board and the dealership list. No network, no
 * production database, no real invoice.
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  dealers: vi.fn(), query: vi.fn(), create: vi.fn(), append: vi.fn(), appendable: vi.fn(),
  board: vi.fn(), activeVin: vi.fn(), email: vi.fn(),
}))
vi.mock('@/platform/db', () => ({ getDb: vi.fn() }))
vi.mock('@/platform/blob', () => ({ deletePhoto: vi.fn() }))
vi.mock('@/platform/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/apps/workflow/db', () => ({
  createServiceOrder: m.board, findOrCreateVehicle: async () => ({ id: 'veh' }), findActiveOrderByVin: m.activeVin,
}))
vi.mock('@/apps/vehicle-entry/db', () => ({ listDealerships: m.dealers }))
vi.mock('@/apps/quickbooks/client', () => ({ queryQBO: m.query, qboEscape: (s: string) => s }))
vi.mock('@/apps/quickbooks/customers', () => ({ reconcileCustomerEmail: m.email }))
vi.mock('@/apps/quickbooks/invoices', () => ({ findAppendableInvoice: m.appendable }))
vi.mock('@/apps/quickbooks/invoice-write', () => ({
  resolveDealerDetailItem: async () => 'item', resolveDueOnReceiptTermId: async () => 'term',
  createDealerInvoice: m.create, appendDealerLine: m.append, getInvoiceLineDescriptions: async () => [],
}))

import { getDb } from '@/platform/db'
import { checkInDealerVehicle, previewDealerCheckIn, retryQueuedCheckIns, type CheckInInput } from './service'

const pg = new PGlite()
const A = { id: randomUUID(), stockPrefix: 'AB', name: 'Dealer A', qbCustomerId: '101', active: true, billingEmail: null }
const B = { id: randomUUID(), stockPrefix: null, name: 'Dealer B', qbCustomerId: '102', active: true, billingEmail: 'ap@dealer-b.test' }
const STOCK = 'AB00152'
const approval = { key: 'tony', name: 'Tony', dealerContact: 'Buyer' }
const sale = { invoiceId: '44', invoiceNumber: '5544', syncToken: '0', lineCount: 1 }

const input = (over: Partial<CheckInInput> = {}): CheckInInput => ({
  stockNumber: STOCK, dealershipId: B.id, clientRequestId: randomUUID(), rate: 175,
  dataType: 'production', approvedBy: 'Desk', year: '2024', make: 'Example', model: 'Coupe', ...over,
})
const qbInvoice = (lines: Array<Record<string, unknown>>, over: Record<string, unknown> = {}) => ({
  Id: '88', DocNumber: '1234', CustomerRef: { value: '101', name: A.name }, TxnDate: '2025-05-01', TotalAmt: 200, Balance: 0,
  EmailStatus: 'EmailSent', Line: lines.map((l) => ({ Amount: 200, DetailType: 'SalesItemLineDetail', ...l })), ...over,
})
const rows = async <T = Record<string, unknown>>(q: string, p: unknown[] = []) => (await pg.query(q, p)).rows as T[]
const scanRows = () => rows<{ id: string; status: string; qb_sync_status: string | null; qb_invoice_number: string | null; rate: number | null; qb_sync_error: string | null }>(
  'SELECT * FROM dealer_scans ORDER BY created_at')
const eventsOf = (type: string) => rows<{ scan_id: string; actor: string | null; new_value: Record<string, unknown>; note: string | null }>(
  'SELECT * FROM dealer_scan_events WHERE event_type = $1 ORDER BY created_at', [type])

/** A 45-day-old approved, billed check-in of the same stock at ANOTHER dealership, typed differently. */
async function prior(over: { stock?: string; status?: string; sync?: string; dataType?: string } = {}) {
  await pg.query(
    `INSERT INTO dealer_scans (stock_number, created_at, updated_at, approved_at, dealership_id, status, qb_invoice_number, qb_sync_status, qb_synced_at, rate, data_type)
     VALUES ($1, now() - interval '45 days', now() - interval '45 days', now() - interval '45 days', $2, $3, '1234', $4, now() - interval '45 days', 200, $5)`,
    [over.stock ?? 'ab-00152', A.id, over.status ?? 'approved', over.sync ?? 'synced', over.dataType ?? 'production'])
}

beforeAll(async () => {
  for (const f of ['0003_dealer_checkin', '0004_scan_instrumentation', '0005_dealer_scan_images', '0069_dealer_scan_external_invoice']) {
    await pg.exec(readFileSync(`drizzle/migrations/manual/${f}.sql`, 'utf8'))
  }
  vi.mocked(getDb).mockReturnValue(drizzle(pg) as unknown as ReturnType<typeof getDb>)
}, 20000)
afterAll(() => pg.close())
beforeEach(async () => {
  await pg.exec('TRUNCATE dealer_scans, dealer_scan_events')
  vi.clearAllMocks()
  m.dealers.mockResolvedValue([A, B])
  m.query.mockResolvedValue({ Invoice: [] })
  m.appendable.mockResolvedValue(null)
  m.activeVin.mockResolvedValue(null)
  m.email.mockResolvedValue({ billEmail: 'ap@dealer-b.test', conflict: false })
  m.board.mockImplementation(async () => ({ id: randomUUID(), orderNumber: 'SO-TEST' }))
  m.create.mockResolvedValue(sale)
  m.append.mockResolvedValue({ ...sale, lineCount: 2 })
})

describe('first visit', () => {
  it('bills once at the entered price for the selected dealer and keeps the stock in the Job notes', async () => {
    const res = await checkInDealerVehicle(input())
    expect(res).toMatchObject({ ok: true, outcome: 'created_invoice', invoice: { number: '5544', rate: 175 } })
    expect(m.create).toHaveBeenCalledTimes(1)
    expect(m.create).toHaveBeenCalledWith(expect.objectContaining({
      customerId: '102', billEmail: 'ap@dealer-b.test', line: expect.objectContaining({ amount: 175, description: '2024 Example Coupe #AB00152' }),
    }))
    expect(m.board).toHaveBeenCalledWith(expect.objectContaining({ source: 'dealer', customerName: 'Dealer B', notes: expect.stringContaining('Stock: AB00152') }))
    expect((await scanRows())[0]).toMatchObject({ status: 'approved', qb_sync_status: 'synced', qb_invoice_number: '5544', rate: 175 })
    expect(await eventsOf('repeat_approved')).toHaveLength(0)
  })

  it('rejects a missing stock number before anything is billed, even with a manager approval', async () => {
    for (const stockNumber of [null, '   ', ' # - ']) {
      const res = await checkInDealerVehicle(input({ stockNumber }), approval)
      expect(res).toMatchObject({ ok: false, outcome: 'error' })
      expect(res.error).toMatch(/stock number/i)
    }
    expect(m.query).not.toHaveBeenCalled()
    expect(m.create).not.toHaveBeenCalled()
    expect(m.board).not.toHaveBeenCalled()
  })

  it('lets exactly one of two simultaneous devices bill a first visit', async () => {
    const results = await Promise.all([checkInDealerVehicle(input()), checkInDealerVehicle(input())])
    expect(results.filter((r) => r.ok)).toHaveLength(1)
    expect(results.find((r) => !r.ok)).toMatchObject({ outcome: 'duplicate' })
    expect(m.create).toHaveBeenCalledTimes(1)
    expect(m.board).toHaveBeenCalledTimes(1)
    expect((await scanRows()).filter((s) => s.status === 'checking')).toHaveLength(0)
  })

  it('refuses while another device holds a live claim on the stock, but not a stale one', async () => {
    await pg.query(`INSERT INTO dealer_scans (stock_number, status, updated_at) VALUES ('ab 00152', 'checking', now())`)
    const busy = await checkInDealerVehicle(input())
    expect(busy).toMatchObject({ ok: false, outcome: 'duplicate' })
    expect(busy.error).toMatch(/right now/i)
    expect(m.query).not.toHaveBeenCalled()
    expect(m.create).not.toHaveBeenCalled()

    await pg.query(`UPDATE dealer_scans SET updated_at = now() - interval '1 hour' WHERE status = 'checking'`)
    expect((await checkInDealerVehicle(input())).ok).toBe(true)
    expect(m.create).toHaveBeenCalledTimes(1)
  })
})

describe('repeat stock without approval', () => {
  it('holds a 45-day-old repeat from another dealership — no QB write, no Job, no queue — even with force and spoofed fields', async () => {
    await prior()
    const spoofed = { ...input({ force: true, approvedBy: 'Anonymous' }), role: 'manager', approval, managerPin: '716039' } as CheckInInput
    const res = await checkInDealerVehicle(spoofed)
    expect(res).toMatchObject({ ok: false, outcome: 'duplicate', duplicate: { existingInvoiceNumber: '1234', kind: 'repeat' } })
    for (const part of [STOCK, 'Dealer A', '1234', '$200.00']) expect(res.duplicate!.reason).toContain(part)
    expect(m.email).not.toHaveBeenCalled()
    expect(m.create).not.toHaveBeenCalled()
    expect(m.append).not.toHaveBeenCalled()
    expect(m.board).not.toHaveBeenCalled()
    const mine = (await scanRows()).at(-1)!
    expect(mine).toMatchObject({ status: 'duplicate_skipped', qb_sync_status: null })
    expect(JSON.stringify(await rows('SELECT * FROM dealer_scan_events'))).not.toContain('716039')
  })

  it('preview and confirm run the same all-time check; confirm re-checks even after a clear preview', async () => {
    expect((await previewDealerCheckIn(input())).duplicate).toBeNull()
    m.query.mockResolvedValue({ Invoice: [qbInvoice([{ Id: '1', Description: 'Example Coupe #AB00152' }])] })
    const preview = await previewDealerCheckIn(input())
    expect(preview.ok).toBe(false)
    expect(preview.duplicate?.reason).toContain('1234')
    const res = await checkInDealerVehicle(input())
    expect(res).toMatchObject({ ok: false, outcome: 'duplicate', duplicate: { existingInvoiceNumber: '1234' } })
    expect(m.create).not.toHaveBeenCalled()
  })

  it('is exact about the stock: #AB00152A and #AB0015 on old invoices are different vehicles', async () => {
    m.query.mockResolvedValue({ Invoice: [qbInvoice([{ Id: '1', Description: 'Car #AB00152A' }, { Id: '2', Description: 'Car #AB0015' }])] })
    expect((await checkInDealerVehicle(input())).ok).toBe(true)
  })

  it('ignores removed, errored and non-production scans (they were never billed here)', async () => {
    await prior({ status: 'removed', sync: 'removed' })
    await prior({ status: 'error' })
    await prior({ status: 'duplicate_skipped' })
    await prior({ dataType: 'test' })
    expect((await checkInDealerVehicle(input())).ok).toBe(true)
  })

  it('a VIN already on the Work Board never hides the stock repeat, and still blocks on its own', async () => {
    m.activeVin.mockResolvedValue({ id: 'order-vin' })
    await prior()
    const both = await checkInDealerVehicle(input({ vin: '1HGES16575L000001' }))
    expect(both.duplicate).toMatchObject({ kind: 'repeat', existingInvoiceNumber: '1234' })

    await pg.exec('TRUNCATE dealer_scans, dealer_scan_events')
    const vinOnly = await checkInDealerVehicle(input({ vin: '1HGES16575L000001' }))
    expect(vinOnly).toMatchObject({ ok: false, outcome: 'duplicate', duplicate: { kind: 'vin_active', existingOrderId: 'order-vin' } })
    expect(m.create).not.toHaveBeenCalled()
    expect(m.board).not.toHaveBeenCalled()
  })

  it('fails closed when history cannot be read: nothing billed, nothing queued, no claim left behind', async () => {
    m.query.mockRejectedValue(new Error('history offline: token=abc'))
    const res = await checkInDealerVehicle(input(), approval)
    expect(res).toMatchObject({ ok: false, outcome: 'error' })
    expect(res.error).not.toContain('token=abc')
    expect(m.create).not.toHaveBeenCalled()
    expect(m.board).not.toHaveBeenCalled()
    expect((await scanRows())[0]).toMatchObject({ status: 'error', qb_sync_status: null })
    await expect(previewDealerCheckIn(input())).rejects.toThrow(/history/i)
  })
})

describe('manager-approved repeat', () => {
  it('writes the audit record BEFORE billing, then bills the selected dealer at the exact price', async () => {
    await prior()
    let loggedBeforeWrite: string[] = []
    m.create.mockImplementation(async () => {
      loggedBeforeWrite = (await rows<{ event_type: string }>('SELECT event_type FROM dealer_scan_events')).map((r) => r.event_type)
      return sale
    })
    const rid = randomUUID()
    const res = await checkInDealerVehicle(input({ clientRequestId: rid }), approval)
    expect(res).toMatchObject({ ok: true, outcome: 'created_invoice' })
    expect(loggedBeforeWrite).toEqual(expect.arrayContaining(['repeat_approved', 'qb_write_intent']))
    expect(m.create).toHaveBeenCalledWith(expect.objectContaining({ customerId: '102', line: expect.objectContaining({ amount: 175 }) }))
    const [log] = await eventsOf('repeat_approved')
    expect(log.actor).toBe('Tony')
    expect(log.new_value).toMatchObject({
      decision: 'bill', approvedByKey: 'tony', approvedByName: 'Tony', dealerContact: 'Buyer', rate: 175,
      dealershipId: B.id, stockNumber: STOCK, stockKey: STOCK, clientRequestId: rid, operator: 'Desk',
    })
    expect((log.new_value.priorEvidence as Array<Record<string, unknown>>)[0]).toMatchObject({ source: 'scan', invoiceNumber: '1234' })
    expect(m.board).toHaveBeenCalledWith(expect.objectContaining({ notes: expect.stringMatching(/Stock: AB00152 .*Repeat approved by Tony/) }))
  })

  it('a replayed approval (double tap or lost response) never bills or logs twice', async () => {
    await prior()
    const body = input()
    const first = await checkInDealerVehicle(body, approval)
    const again = await checkInDealerVehicle({ ...body }, approval)
    expect(first.ok).toBe(true)
    expect(again).toMatchObject({ ok: true, replayed: true, serviceOrderId: first.serviceOrderId, invoice: { number: '5544' } })
    expect(m.create).toHaveBeenCalledTimes(1)
    expect(m.board).toHaveBeenCalledTimes(1)
    expect(await eventsOf('repeat_approved')).toHaveLength(1)
  })

  it('never bills again on the same request after QuickBooks succeeded but the Work Board failed', async () => {
    await prior()
    m.board.mockRejectedValueOnce(new Error('board unavailable: secret-detail'))
    const body = input()
    const first = await checkInDealerVehicle(body, approval)
    expect(first).toMatchObject({ ok: false, outcome: 'error' })
    expect(first.error).toMatch(/QuickBooks was billed/)
    expect(first.error).not.toContain('secret-detail')
    for (const grant of [approval, undefined]) {
      const again = await checkInDealerVehicle({ ...body }, grant)
      expect(again).toMatchObject({ ok: false, outcome: 'error' })
      expect(again.error).toMatch(/do not scan it again/i)
    }
    expect(m.create).toHaveBeenCalledTimes(1)
    expect(m.board).toHaveBeenCalledTimes(1)
    expect(await eventsOf('repeat_approved')).toHaveLength(1)
    await retryQueuedCheckIns()
    expect(m.create).toHaveBeenCalledTimes(1)
  })

  it('an approval without a request id cannot be replay-protected, so it is refused', async () => {
    await prior()
    const res = await checkInDealerVehicle(input({ clientRequestId: null }), approval)
    expect(res).toMatchObject({ ok: false, outcome: 'error' })
    expect(m.create).not.toHaveBeenCalled()
  })

  it('an incomplete approval object is no approval', async () => {
    await prior()
    const res = await checkInDealerVehicle(input(), { key: 'tony', name: 'Tony', dealerContact: '  ' })
    expect(res).toMatchObject({ ok: false, outcome: 'duplicate' })
    expect(m.create).not.toHaveBeenCalled()
  })
})

describe('no-charge redo', () => {
  it('puts a repeat on the Work Board with no QuickBooks write, no queue, and an audit record', async () => {
    await prior()
    const res = await checkInDealerVehicle(input({ noCharge: true, rate: 0 }))
    expect(res).toMatchObject({ ok: true, outcome: 'no_charge' })
    expect(res.serviceOrderId).toBeTruthy()
    expect(res.invoice).toBeUndefined()
    expect(m.board).toHaveBeenCalledWith(expect.objectContaining({ notes: expect.stringMatching(/Stock: AB00152 .*NO CHARGE/) }))
    expect((await scanRows()).at(-1)).toMatchObject({ status: 'approved', qb_sync_status: 'no_charge', rate: 0, qb_invoice_number: null })
    const [log] = await eventsOf('repeat_no_charge')
    expect(log.new_value).toMatchObject({ decision: 'no_charge', stockKey: STOCK, dealershipId: B.id, operator: 'Desk' })
    await retryQueuedCheckIns()
    expect(m.email).not.toHaveBeenCalled()
    expect(m.create).not.toHaveBeenCalled()
    expect(m.append).not.toHaveBeenCalled()
  })

  it('is refused for a vehicle with no history (it would be free work with no record of why)', async () => {
    const res = await checkInDealerVehicle(input({ noCharge: true, rate: 0 }))
    expect(res).toMatchObject({ ok: false, outcome: 'error' })
    expect(m.board).not.toHaveBeenCalled()
    expect(m.create).not.toHaveBeenCalled()
  })
})

describe('queued retry', () => {
  /** The previous visit's paid line: Dealer A, $200, serviced in 2025. */
  const line = (Id: string) => ({ Id, Description: 'Example Coupe #AB00152', SalesItemLineDetail: { ServiceDate: '2025-05-03' } })
  /** The line THIS check-in writes: the exact description, $175, today's service date. */
  const today = () => new Date().toISOString().slice(0, 10)
  const ours = (Id: string, over: Record<string, unknown> = {}) => ({
    Id, Description: '2024 Example Coupe #AB00152', Amount: 175, SalesItemLineDetail: { ServiceDate: today() }, ...over,
  })
  /** An invoice of Dealer B — the dealer being billed in these tests. */
  const invoiceB = (lines: Array<Record<string, unknown>>) => qbInvoice(lines, { Id: '77', DocNumber: '6001', CustomerRef: { value: '102', name: B.name }, TxnDate: today() })
  async function queueOne(over: Partial<CheckInInput> = {}, withApproval = false) {
    m.create.mockRejectedValueOnce(new Error('QuickBooks timeout'))
    const res = await checkInDealerVehicle(input(over), withApproval ? approval : undefined)
    expect(res).toMatchObject({ ok: true, outcome: 'queued' })
    return res
  }

  it('writes a queued first visit exactly once, even when two drains run together', async () => {
    const q = await queueOne()
    const [r1, r2] = await Promise.all([retryQueuedCheckIns(), retryQueuedCheckIns()])
    expect(r1.synced + r2.synced).toBe(1)
    expect(m.create).toHaveBeenCalledTimes(2) // the failed first attempt + one retry
    expect((await scanRows()).find((s) => s.id === q.scanId)).toMatchObject({ qb_sync_status: 'synced', qb_invoice_number: '5544' })
    // Both attempts carry the same QuickBooks request id, customer, amount and service date.
    for (const [params] of m.create.mock.calls) {
      expect(params).toMatchObject({ requestId: q.scanId, customerId: '102', line: { amount: 175, serviceDate: today(), description: '2024 Example Coupe #AB00152' } })
    }
    await retryQueuedCheckIns()
    expect(m.create).toHaveBeenCalledTimes(2)
  })

  it('an append names the scan, the confirmed customer and the SyncToken it was chosen at — first try and retry', async () => {
    m.appendable.mockResolvedValue({ id: '77', docNumber: '6001', syncToken: '9' })
    m.append.mockRejectedValueOnce(new Error('QuickBooks timeout'))
    const q = await checkInDealerVehicle(input())
    expect(q.outcome).toBe('queued')
    m.appendable.mockResolvedValue({ id: '77', docNumber: '6001', syncToken: '10' })
    expect((await retryQueuedCheckIns()).synced).toBe(1)
    expect(m.append).toHaveBeenCalledTimes(2)
    expect(m.append.mock.calls.map(([p]) => p)).toEqual([
      expect.objectContaining({ requestId: q.scanId, customerId: '102', expectedSyncToken: '9', invoiceId: '77', line: expect.objectContaining({ amount: 175 }) }),
      expect.objectContaining({ requestId: q.scanId, customerId: '102', expectedSyncToken: '10', invoiceId: '77', line: expect.objectContaining({ amount: 175 }) }),
    ])
    expect(m.create).not.toHaveBeenCalled()
  })

  it('keeps cents exactly on the first write and on the retry (the integer rate column is left empty)', async () => {
    const q = await queueOne({ rate: 175.5 })
    expect((await scanRows())[0]).toMatchObject({ qb_sync_status: 'queued', rate: null })
    expect((await retryQueuedCheckIns()).synced).toBe(1)
    expect(m.create.mock.calls.map(([p]) => p.line.amount)).toEqual([175.5, 175.5])
    expect((await eventsOf('qb_write_intent'))[0]).toMatchObject({ scan_id: q.scanId, new_value: { rate: 175.5 } })
  })

  it('with onlyScanId retries just that scan and touches nothing else', async () => {
    const q = await queueOne()
    await pg.query(`INSERT INTO dealer_scans (stock_number, status, qb_sync_status, rate, dealership_id) VALUES ('AB00900', 'approved', 'queued', 200, $1)`, [B.id])
    await pg.query(`INSERT INTO dealer_scans (stock_number, status, updated_at) VALUES ('AB00777', 'checking', now() - interval '1 hour')`)
    const r = await retryQueuedCheckIns(1, q.scanId)
    expect(r).toMatchObject({ processed: 1, synced: 1 })
    expect(m.create).toHaveBeenCalledTimes(2)
    const others = await rows<{ stock_number: string; status: string; qb_sync_status: string | null }>(
      `SELECT stock_number, status, qb_sync_status FROM dealer_scans WHERE stock_number <> 'AB00152' ORDER BY stock_number`)
    expect(others).toEqual([
      { stock_number: 'AB00777', status: 'checking', qb_sync_status: null },
      { stock_number: 'AB00900', status: 'approved', qb_sync_status: 'queued' },
    ])
    expect(await retryQueuedCheckIns(1, q.scanId)).toMatchObject({ processed: 0, synced: 0 })
    expect(await retryQueuedCheckIns(1, randomUUID())).toMatchObject({ processed: 0, synced: 0 })
    expect(m.create).toHaveBeenCalledTimes(2)
  })

  it('links instead of billing again when the "failed" write actually landed', async () => {
    const q = await queueOne()
    m.query.mockResolvedValue({ Invoice: [invoiceB([ours('3')])] })
    const r = await retryQueuedCheckIns()
    expect(r.details[0]).toMatchObject({ scanId: q.scanId, result: 'synced', invoice: '6001' })
    expect(m.create).toHaveBeenCalledTimes(1) // only the original attempt
    expect((await scanRows())[0]).toMatchObject({ qb_sync_status: 'synced', qb_invoice_number: '6001' })
  })

  it('never takes a new line as its receipt when the customer, amount or service date is not this visit’s', async () => {
    const wrong = [
      qbInvoice([ours('3')]),                                              // right line, Dealer A's invoice
      invoiceB([ours('3', { Amount: 200 })]),                              // right dealer, not the approved amount
      invoiceB([ours('3', { SalesItemLineDetail: { ServiceDate: '2025-05-03' } })]), // another visit's date
      invoiceB([ours('3', { SalesItemLineDetail: undefined })]),           // no service date on the line
    ]
    for (const inv of wrong) {
      await pg.exec('TRUNCATE dealer_scans, dealer_scan_events')
      m.query.mockResolvedValue({ Invoice: [] })
      m.create.mockClear()
      const q = await queueOne()
      m.query.mockResolvedValue({ Invoice: [inv] })
      const r = await retryQueuedCheckIns()
      expect(r.details[0]).toMatchObject({ scanId: q.scanId, result: 'held' })
      expect((await scanRows())[0]).toMatchObject({ qb_sync_status: 'needs_review', qb_invoice_number: null })
      expect(m.create).toHaveBeenCalledTimes(1)
    }
  })

  it('holds when the intent no longer describes the scan: customer, stock or price changed', async () => {
    const changes: Array<() => Promise<unknown>> = [
      async () => m.dealers.mockResolvedValue([A, { ...B, qbCustomerId: '999' }]),
      async () => pg.query(`UPDATE dealer_scans SET stock_number = 'AB00153'`),
      async () => pg.query(`UPDATE dealer_scans SET rate = 200`),
    ]
    for (const change of changes) {
      await pg.exec('TRUNCATE dealer_scans, dealer_scan_events')
      m.dealers.mockResolvedValue([A, B])
      m.create.mockClear()
      await queueOne()
      await change()
      expect((await retryQueuedCheckIns()).details[0]).toMatchObject({ result: 'held' })
      expect(m.create).toHaveBeenCalledTimes(1)
      expect(m.append).not.toHaveBeenCalled()
    }
  })

  it('a queued APPROVED repeat is not "proven written" by the old line; it is written once, then never again', async () => {
    m.query.mockResolvedValue({ Invoice: [qbInvoice([line('1')])] }) // the previous visit's paid line
    const q = await queueOne({}, true)
    const first = await retryQueuedCheckIns()
    expect(first.details[0]).toMatchObject({ scanId: q.scanId, result: 'synced' })
    expect(m.create).toHaveBeenCalledTimes(2)
    await retryQueuedCheckIns()
    expect(m.create).toHaveBeenCalledTimes(2)
    expect(await eventsOf('repeat_approved')).toHaveLength(1)
  })

  it('a queued approved repeat whose write landed is linked to the NEW line, not billed a third time', async () => {
    m.query.mockResolvedValue({ Invoice: [qbInvoice([line('1')])] })
    await queueOne({}, true)
    m.query.mockResolvedValue({ Invoice: [qbInvoice([line('1')]), invoiceB([ours('1')])] })
    const r = await retryQueuedCheckIns()
    expect(r.details[0]).toMatchObject({ result: 'synced', invoice: '6001' })
    expect(m.create).toHaveBeenCalledTimes(1)
  })

  it('holds for manual review when another visit of the stock was billed since — with or without a new line', async () => {
    for (const laterLines of [[invoiceB([ours('3')])], []]) {
      await pg.exec('TRUNCATE dealer_scans, dealer_scan_events')
      m.query.mockResolvedValue({ Invoice: [] })
      m.create.mockClear()
      const q = await queueOne()
      await pg.query(
        `INSERT INTO dealer_scans (stock_number, created_at, status, qb_invoice_number, qb_sync_status, qb_synced_at, rate, dealership_id)
         VALUES ('AB00152', now() + interval '1 minute', 'approved', '6001', 'synced', now() + interval '1 minute', 175, $1)`, [B.id])
      m.query.mockResolvedValue({ Invoice: laterLines })
      const r = await retryQueuedCheckIns()
      expect(r.details[0]).toMatchObject({ scanId: q.scanId, result: 'held' })
      expect(m.create).toHaveBeenCalledTimes(1)
      expect((await scanRows()).find((s) => s.id === q.scanId)).toMatchObject({ qb_sync_status: 'needs_review' })
      await retryQueuedCheckIns()
      expect(m.create).toHaveBeenCalledTimes(1)
    }
  })

  it('never bills a queued repeat that has no recorded approval (queued before this protection)', async () => {
    await prior()
    const [{ id }] = await rows<{ id: string }>(
      `INSERT INTO dealer_scans (stock_number, status, qb_sync_status, rate, dealership_id) VALUES ('AB00152', 'approved', 'queued', 200, $1) RETURNING id`, [B.id])
    const r = await retryQueuedCheckIns()
    expect(r.details[0]).toMatchObject({ scanId: id, result: 'held' })
    expect(m.create).not.toHaveBeenCalled()
    expect(m.append).not.toHaveBeenCalled()
  })

  it('leaves the scan queued and writes nothing when history cannot be read', async () => {
    const q = await queueOne()
    m.query.mockRejectedValue(new Error('offline'))
    const r = await retryQueuedCheckIns()
    expect(r.details[0]).toMatchObject({ scanId: q.scanId, result: 'failed' })
    expect(m.create).toHaveBeenCalledTimes(1)
    expect((await scanRows())[0]).toMatchObject({ qb_sync_status: 'queued' })
  })

  it('a retry write that fails again stays queued and is still safe on the next run', async () => {
    await queueOne()
    m.create.mockRejectedValueOnce(new Error('still down'))
    expect((await retryQueuedCheckIns()).synced).toBe(0)
    expect((await scanRows())[0]).toMatchObject({ qb_sync_status: 'queued' })
    expect((await retryQueuedCheckIns()).synced).toBe(1)
    expect(m.create).toHaveBeenCalledTimes(3)
  })

  it('skips hand-made (external) invoices and releases abandoned claims', async () => {
    await pg.query(`INSERT INTO dealer_scans (stock_number, status, qb_sync_status, qb_invoice_external, qb_invoice_number, dealership_id) VALUES ('AB00999', 'approved', 'queued', true, '100937', $1)`, [B.id])
    await pg.query(`INSERT INTO dealer_scans (stock_number, status, updated_at) VALUES ('AB00777', 'checking', now() - interval '1 hour')`)
    await pg.query(`INSERT INTO dealer_scans (stock_number, status, qb_sync_status, updated_at, dealership_id, rate) VALUES ('AB00888', 'approved', 'syncing', now() - interval '1 hour', $1, 200)`, [B.id])
    await retryQueuedCheckIns()
    expect(m.create).toHaveBeenCalledTimes(1) // only the abandoned AB00888 sync, never the external one
    expect(m.create).toHaveBeenCalledWith(expect.objectContaining({ line: expect.objectContaining({ amount: 200 }) }))
    const after = await rows<{ stock_number: string; status: string; qb_sync_status: string | null }>('SELECT stock_number, status, qb_sync_status FROM dealer_scans ORDER BY stock_number')
    expect(after).toEqual([
      { stock_number: 'AB00777', status: 'error', qb_sync_status: null },
      { stock_number: 'AB00888', status: 'approved', qb_sync_status: 'synced' },
      { stock_number: 'AB00999', status: 'approved', qb_sync_status: 'queued' },
    ])
  })
})
