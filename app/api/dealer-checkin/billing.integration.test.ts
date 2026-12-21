import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { dailyProduction, weeklyProduction } from '@/apps/workflow/production'
import { getDb } from '@/platform/db'
import { signEmployeeSession } from '@/apps/auth/employee-session'
import { POST } from './route'
import { POST as preview } from './preview/route'
import { POST as attach, GET as status } from './attach/route'
import { retryQueuedCheckIns } from '@/apps/dealer-checkin/service'

// Real route, signed sessions, service, claims, Drizzle SQL and audit trail. No external systems.
const mock = vi.hoisted(() => ({
  dealers: vi.fn(), history: vi.fn(), write: vi.fn(), board: vi.fn(), order: vi.fn(), email: vi.fn(),
}))
vi.mock('@/platform/db', () => ({ getDb: vi.fn() }))
vi.mock('@/platform/blob', () => ({ deletePhoto: vi.fn() }))
vi.mock('@/apps/workflow/db', () => ({
  createServiceOrder: mock.board, findOrCreateVehicle: async () => ({ id: 'test' }),
  findActiveOrderByVin: async () => null, getOrderWithContext: mock.order, appendOrderNote: vi.fn(),
}))
vi.mock('@/apps/vehicle-entry/db', () => ({ listDealerships: mock.dealers }))
vi.mock('@/apps/quickbooks/client', () => ({ queryQBO: mock.history, qboEscape: (s: string) => s }))
vi.mock('@/apps/quickbooks/config', () => ({ getEnvironment: () => 'production' }))
vi.mock('@/apps/quickbooks/customers', () => ({ reconcileCustomerEmail: mock.email }))
vi.mock('@/apps/quickbooks/invoice-write', () => ({
  resolveDealerDetailItem: async () => 'detail', resolveDueOnReceiptTermId: async () => 'terms',
  createDealerInvoice: mock.write, appendDealerLine: mock.write, getInvoiceLineDescriptions: async () => [],
}))

const pg = new PGlite()
const a = { id: randomUUID(), stockPrefix: 'AB', name: 'Dealer A', qbCustomerId: '101', active: true }
const b = { id: randomUUID(), stockPrefix: null, name: 'Dealer B', qbCustomerId: '102', active: true }
const approved = { managerPin: '716039', dealerContact: 'Buyer' }
const stockNumber = 'AB00152'
const sale = { invoiceId: '44', invoiceNumber: '5544', lineCount: 1 }
const former = { Id: '88', DocNumber: '1234', CustomerRef: { value: '101', name: a.name },
  TxnDate: '2025-05-01', TotalAmt: 200, Balance: 0, EmailStatus: 'EmailSent',
  Line: [{ Id: '1', Description: 'Example Coupe #AB00152', Amount: 200, DetailType: 'SalesItemLineDetail',
    SalesItemLineDetail: { ServiceDate: '2025-05-03' } }] }
let token: string
function req(fields: Record<string, unknown> = {}) {
  return new Request('http://shop.test/api/dealer-checkin', {
    method: 'POST', headers: { cookie: 'ps_emp=' + token, 'x-qb-write-approved': 'true' },
    body: JSON.stringify({ stockNumber, dealershipId: b.id, clientRequestId: randomUUID(), rate: 175, ...fields }),
  })
}
beforeAll(async () => {
  vi.stubEnv('PIN_TONY', approved.managerPin)
  vi.stubEnv('IDENTITY_SECRET', 'test-session-only')
  token = await signEmployeeSession({ name: 'Desk', key: 'desk', role: 'employee' })
  for (const f of ['0003_dealer_checkin', '0004_scan_instrumentation', '0005_dealer_scan_images', '0069_dealer_scan_external_invoice']) {
    await pg.exec(readFileSync('drizzle/migrations/manual/' + f + '.sql', 'utf8'))
  }
  await pg.exec(`
    CREATE TABLE service_orders (id uuid primary key, status text, completed_at timestamptz, customer_name text, source text,
      order_number text, services text[], completed_by text, production_date_override date, service_type text, vehicle_id uuid);
    CREATE TABLE dealerships (id uuid primary key, name text, qb_customer_id text);
    CREATE TABLE vehicles (id uuid primary key, year text, make text, model text);
    CREATE TABLE job_estimates (id uuid, service_order_id uuid, explicit_total_cents int, agreed_price_cents int);
    CREATE TABLE job_line_items (job_service_id uuid, price_cents int, qty numeric, generated boolean);
    CREATE TABLE job_services (id uuid, job_estimate_id uuid);
  `)
  for (const d of [a,b]) await pg.query('INSERT INTO dealerships VALUES ($1,$2,$3)', [d.id,d.name,d.qbCustomerId])
  vi.mocked(getDb).mockReturnValue(drizzle(pg) as unknown as ReturnType<typeof getDb>)
}, 20000)
afterAll(async () => { vi.unstubAllEnvs(); await pg.close() })
beforeEach(async () => {
  await pg.exec('TRUNCATE dealer_scans, dealer_scan_events, service_orders')
  vi.clearAllMocks()
  mock.dealers.mockResolvedValue([a,b])
  mock.history.mockResolvedValue({ Invoice: [] })
  mock.email.mockResolvedValue({ billEmail: 'dealer@example.test' })
  mock.board.mockImplementation(async () => {
    const id = randomUUID()
    await pg.query("INSERT INTO service_orders (id, status, source) VALUES ($1, 'arrived','dealer')", [id])
    return { id, orderNumber: 'SO-TEST' }
  })
  mock.write.mockResolvedValue(sale)
})
async function prior() {
  await pg.query(`INSERT INTO dealer_scans (stock_number,created_at,approved_at,dealership_id,status,qb_invoice_number,qb_sync_status,rate)
    VALUES ('ab-00152',now()-interval '45 days',now()-interval '45 days',$1,'approved','1234','synced',200)`, [a.id])
}
it('holds a 45-day-old repeat at a different dealer and ignores force, even if the previous line disappeared', async () => {
  await prior()
  const p = await (await preview(req())).json()
  expect(p.duplicate?.reason).toContain('1234')
  const res = await POST(req({ force: true, role: 'manager', approvedBy: 'Anonymous', dataType: 'test' }))
  expect(res.status).toBe(409)
  expect(mock.email).not.toHaveBeenCalled()
  expect(mock.write).not.toHaveBeenCalled()
  expect(mock.board).not.toHaveBeenCalled()
})
it('rechecks at confirmation even when the preview was clear and only a paid QB invoice matches', async () => {
  expect((await (await preview(req())).json()).duplicate).toBeNull()
  mock.history.mockResolvedValue({ Invoice: [former] })
  expect((await POST(req())).status).toBe(409)
  expect(mock.write).not.toHaveBeenCalled()
})
it('records approval and bills the selected dealer and exact price only once, including after a lost response', async () => {
  await prior()
  const body = { ...approved, clientRequestId: randomUUID() }
  const first = await POST(req(body))
  expect(first.status).toBe(200)
  await POST(req(body))
  expect(mock.write).toHaveBeenCalledTimes(1)
  expect(mock.write).toHaveBeenCalledWith(expect.objectContaining({ customerId: b.qbCustomerId, billEmail: 'dealer@example.test',
    line: expect.objectContaining({ amount: 175, description: expect.stringContaining(stockNumber) }) }))
  expect(mock.board).toHaveBeenCalledTimes(1)
  const log = (await pg.query("SELECT actor,new_value FROM dealer_scan_events WHERE event_type='repeat_approved'")).rows
  expect(log).toHaveLength(1)
  expect(JSON.stringify(log)).toContain('Tony')
  expect(JSON.stringify(log)).toContain('Buyer')
  expect(JSON.stringify((await pg.query('SELECT * FROM dealer_scan_events')).rows)).not.toContain(approved.managerPin)
})
it('preserves cents on an approved charge, including a queued retry', async () => {
  await prior()
  mock.write.mockRejectedValueOnce(new Error('timeout'))
  const first = await (await POST(req({ ...approved, rate: 175.50 }))).json()
  expect(first.outcome).toBe('queued')
  await retryQueuedCheckIns()
  expect(mock.write).toHaveBeenCalledTimes(2)
  for (const [params] of mock.write.mock.calls) {
    expect(params.line.amount).toBe(175.50)
  }
})
it('counts paid repeats at the exact price and no-charge work at zero in the shop reports', async () => {
  await prior()
  await POST(req({ ...approved, rate: 175.50 }))
  await POST(req({ noCharge: true, rate: 0 }))
  await POST(req({ stockNumber: 'AB00999', rate: 200 }))
  await pg.exec("UPDATE service_orders SET completed_at='2026-12-01T15:00:00Z'")
  const day = await dailyProduction('2026-12-01', 'America/Chicago')
  expect(day.jobs.map(j => j.priceCents).sort((a,b) => Number(a) - Number(b))).toEqual([0,17550,20000])
  expect((await weeklyProduction('2026-12-01', 'America/Chicago')).weekTotalCents).toBe(37550)
})
it('does not reuse an approval or bill again when the Work Board fails after QuickBooks succeeds', async () => {
  await prior()
  mock.board.mockRejectedValueOnce(new Error('board unavailable'))
  const body = { ...approved, clientRequestId: randomUUID() }
  await POST(req(body))
  await POST(req(body))
  expect(mock.write).toHaveBeenCalledTimes(1)
})
it('allows one writer when two devices check in the same first visit', async () => {
  const results = await Promise.all([POST(req()), POST(req())])
  expect(results.filter(r => r.ok)).toHaveLength(1)
  expect(mock.board).toHaveBeenCalledTimes(1)
  expect(mock.write).toHaveBeenCalledTimes(1)
})
it('keeps a no-charge redo off QB, including explicit attach and queue retry', async () => {
  await prior()
  const result = await (await POST(req({ noCharge: true, rate: 0 }))).json()
  expect(result.outcome).toBe('no_charge')
  expect(mock.board).toHaveBeenCalledTimes(1)
  mock.order.mockResolvedValue({ id: result.serviceOrderId, status: 'arrived', source: 'dealer', notes: 'Stock: AB00152 | Dealer B', customerName: b.name, vehicle: {} })
  expect((await attach(req({ serviceOrderId: result.serviceOrderId }))).ok).toBe(false)
  await retryQueuedCheckIns()
  expect(mock.email).not.toHaveBeenCalled()
  expect(mock.write).not.toHaveBeenCalled()
})
it('requires the same approval on a manual board job, never silently linking a previous visit', async () => {
  await prior()
  const serviceOrderId = randomUUID()
  mock.order.mockResolvedValue({ id: serviceOrderId, status: 'arrived', source: 'dealer', notes: 'Stock: AB00152 | Dealer B', customerName: b.name, vehicle: {} })
  const held = await attach(req({ serviceOrderId, force: true, approvedBy: 'Fake' }))
  expect(held.status).toBe(409)
  expect((await held.json()).duplicate.reason).toContain('1234')
  expect(mock.email).not.toHaveBeenCalled()
  expect(mock.write).not.toHaveBeenCalled()
  expect((await attach(req({ serviceOrderId, ...approved, managerPin: '0000' }))).status).toBe(403)
  const stale = await attach(req({ serviceOrderId, ...approved, stockNumber: 'AB00153' }))
  expect(stale.ok).toBe(false)
  expect(mock.write).not.toHaveBeenCalled()
  const result = await attach(req({ serviceOrderId, ...approved }))
  expect(result.ok).toBe(true)
  expect((await result.json()).invoiceNumber).toBe('5544')
  const url = 'http://shop.test/api/dealer-checkin/attach?orderId=' + serviceOrderId
  const manager = await signEmployeeSession({ key: 'tony', name: 'Tony', role: 'manager' })
  const get = async (cookie: string) => (await status(new Request(url, { headers: { cookie: 'ps_emp=' + cookie } }))).json()
  expect((await get(manager)).repeatApproval).toEqual({ manager: 'Tony', dealerContact: 'Buyer' })
  expect((await get(token)).repeatApproval).toBeUndefined()
  expect((await attach(req({ serviceOrderId }))).ok).toBe(true)
  expect(mock.write).toHaveBeenCalledTimes(1)
  expect((await pg.query("SELECT actor FROM dealer_scan_events WHERE event_type='repeat_approved'")).rows).toEqual([{ actor: 'Tony' }])
})
it('recovers the exact write after a link failure and never bills that job again', async () => {
  const serviceOrderId = randomUUID()
  mock.order.mockResolvedValue({ id: serviceOrderId, status: 'arrived', source: 'dealer', notes: 'Stock: AB00152 | Dealer B', customerName: b.name, vehicle: {} })
  await pg.exec("ALTER TABLE dealer_scans ADD CONSTRAINT fail_test_link CHECK (qb_sync_status IS DISTINCT FROM 'synced')")
  try {
    const result = await (await attach(req({ serviceOrderId }))).json()
    expect(result.outcome).toBe('written_pending_link')
  } finally {
    await pg.exec('ALTER TABLE dealer_scans DROP CONSTRAINT fail_test_link')
  }
  mock.history.mockResolvedValue({ Invoice: [former] })
  expect(await (await attach(req({ serviceOrderId }))).json()).toMatchObject({ outcome: 'recovered', invoiceNumber: '5544' })
  expect(mock.write).toHaveBeenCalledTimes(1)
})
it('does not repeat an uncertain attachment even with a manager PIN', async () => {
  const serviceOrderId = randomUUID()
  mock.order.mockResolvedValue({ id: serviceOrderId, status: 'arrived', source: 'dealer', notes: 'Stock: AB00152 | Dealer B', customerName: b.name, vehicle: {} })
  mock.write.mockRejectedValueOnce(new Error('response lost'))
  expect((await attach(req({ serviceOrderId }))).ok).toBe(false)
  expect((await attach(req({ serviceOrderId, ...approved }))).ok).toBe(false)
  expect(mock.write).toHaveBeenCalledTimes(1)
})
it('allows one invoice write across a check-in and a simultaneous manual attachment', async () => {
  const serviceOrderId = randomUUID()
  mock.order.mockResolvedValue({ id: serviceOrderId, status: 'arrived', source: 'dealer', notes: 'Stock: AB 00152 | Dealer B', customerName: b.name, vehicle: {} })
  const results = await Promise.all([POST(req()), attach(req({ serviceOrderId }))])
  expect(results.filter(r => r.ok)).toHaveLength(1)
  expect(mock.write).toHaveBeenCalledTimes(1)
})
it('does not charge a job removed during the stock history check on a queue retry', async () => {
  mock.write.mockRejectedValueOnce(new Error('timeout'))
  const job = await (await POST(req())).json()
  expect(job.outcome).toBe('queued')
  mock.history.mockImplementationOnce(async () => {
    await pg.query("UPDATE dealer_scans SET status='removed' WHERE id=$1", [job.scanId])
    return { Invoice: [] }
  })
  await retryQueuedCheckIns()
  expect(mock.write).toHaveBeenCalledTimes(1)
  expect((await pg.query('SELECT qb_sync_status FROM dealer_scans WHERE id=$1', [job.scanId])).rows[0]).toEqual({ qb_sync_status: 'removed' })
})
it('does not turn a new line at another dealer into a receipt for this queued job', async () => {
  mock.write.mockRejectedValueOnce(new Error('timeout'))
  const job = await (await POST(req())).json()
  expect(job.outcome).toBe('queued')
  mock.history.mockResolvedValue({ Invoice: [former] })
  await retryQueuedCheckIns()
  const row = (await pg.query('SELECT qb_invoice_number,qb_sync_status FROM dealer_scans WHERE id=$1',[job.scanId])).rows[0]
  expect(row).toEqual({ qb_invoice_number: null, qb_sync_status: 'needs_review' })
  expect(mock.write).toHaveBeenCalledTimes(1)
})
it('reuses the same visit key when a manager retries an approved queued charge from the board', async () => {
  await prior()
  mock.write.mockRejectedValueOnce(new Error('timeout'))
  const job = await (await POST(req(approved))).json()
  expect(job.outcome).toBe('queued')
  mock.order.mockResolvedValue({ id: job.serviceOrderId, status: 'arrived', source: 'dealer', notes: 'Stock: AB00152 | Dealer B', customerName: b.name, vehicle: {} })
  const [manual] = await Promise.all([attach(req({ serviceOrderId: job.serviceOrderId })), retryQueuedCheckIns()])
  expect([200, 422]).toContain(manual.status)
  expect(mock.write).toHaveBeenCalledTimes(2)
  for (const [params] of mock.write.mock.calls) {
    expect(params).toMatchObject({ requestId: job.scanId, customerId: b.qbCustomerId, line: { amount: 175 } })
  }
  expect((await pg.query("SELECT * FROM dealer_scan_events WHERE event_type='repeat_approved'")).rows).toHaveLength(1)
})
it('does not charge or queue a stock when history is unavailable', async () => {
  mock.history.mockRejectedValue(new Error('history offline'))
  expect((await POST(req())).ok).toBe(false)
  expect(mock.write).not.toHaveBeenCalled()
  expect((await pg.query("SELECT id FROM dealer_scans WHERE qb_sync_status='queued'")).rows).toHaveLength(0)
})
