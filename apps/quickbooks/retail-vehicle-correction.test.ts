/**
 * Retail vehicle correction → linked QuickBooks invoice. The vehicle lives in the invoice's customer
 * memo; a correction updates it through the one retail Sync in details-only mode, and NEVER lets an
 * unreviewed charge change ride along. Real estimate/draft/payload/sync code against PGlite;
 * QuickBooks mocked at the HTTP layer only.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite'
import { pushSchema } from 'drizzle-kit/api'
import { eq } from 'drizzle-orm'
import * as schema from '@/drizzle/schema'

const holder: { db: PgliteDatabase<typeof schema> | null } = { db: null }
vi.mock('@/platform/db', () => ({ getDb: () => holder.db }))
const flags = vi.hoisted(() => ({ sync: true, create: true }))
vi.mock('@/apps/settings/db', () => ({
  getBusinessConfig: async () => ({
    shopSuppliesEnabled: true, shopSuppliesBps: 300, shopSuppliesCapCents: 2000,
    paymentEnabled: true, paymentBps: 300, paymentLabel: 'Card charge', paymentBasis: 'work_only', defaultTaxBps: 825,
  }),
  shopSuppliesLabel: async () => 'Shop supplies',
  retailQbSyncEnabled: async () => flags.sync,
  retailQbEnabled: async () => flags.create,
}))
type Inv = Record<string, unknown> & { Line: Array<{ Amount: number }> }
const qb = vi.hoisted(() => ({ writes: 0, live: [] as unknown[], invoice: null as null | Record<string, unknown> }))
vi.mock('@/apps/quickbooks/client', () => ({
  qboEscape: (s: string) => s.replace(/'/g, "\\'"),
  queryQBO: async (q: string) => {
    if (/from Invoice where Id = 'INV-1'/i.test(q)) return { Invoice: qb.invoice ? [qb.invoice] : [] }
    if (/from Item MAXRESULTS/i.test(q)) return { Item: qb.live }
    if (/from Item where Name = 'Labor'/i.test(q)) return { Item: [{ Id: '53', Name: 'Labor' }] }
    if (/from Item where Name = 'Fees'/i.test(q)) return { Item: [{ Id: '1010000012', Name: 'Fees' }] }
    if (/from Account/i.test(q)) return { Account: [{ Id: '1', Name: 'Services' }] }
    if (/from Invoice/i.test(q)) return { Invoice: [] }
    throw new Error(`unexpected QBO query: ${q}`)
  },
  qbApiRequest: async (req: { method?: string; path: string; body?: Record<string, unknown> }) => {
    const method = req.method ?? 'GET'
    if (method === 'GET' && req.path === '/invoice/INV-1' && qb.invoice) return { Invoice: qb.invoice }
    if (method === 'POST' && req.path === '/invoice') {
      qb.writes++
      const body = req.body as Inv
      const total = Math.round(body.Line.reduce((s, l) => s + l.Amount, 0) * 100) / 100
      // QuickBooks keeps what it was sent (lines with ids, memo) and bumps the SyncToken.
      qb.invoice = { ...qb.invoice, ...body, Id: 'INV-1', DocNumber: '100900', SyncToken: String(Number(qb.invoice?.SyncToken ?? -1) + 1),
        TotalAmt: total, Balance: total, Line: body.Line.map((l, i) => ({ ...l, Id: String(i + 1) })) }
      return { Invoice: qb.invoice }
    }
    throw new Error(`unexpected QB call: ${method} ${req.path}`)
  },
}))
vi.mock('@/apps/quickbooks/retail-customer', async (orig) => ({
  ...(await orig<object>()),
  resolveRetailCustomer: async () => ({ qbCustomerId: 'CUST-1', billEmail: 'test@example.invalid', matchedBy: 'test', created: false, emailConflict: false, emailStatus: 'ok' }),
  resolveRetailCustomerIdentity: async () => ({ qbCustomerId: 'CUST-1' }),
}))

import { seedProductionCatalog, LIVE_QB_ITEMS, CLEAR_TABLES } from '@/apps/quick-entry/catalog-fixture.test-support'
import { getOrCreateEstimate, promoteTextServices, setExplicitPrice, recomputeEstimate, prepareEstimateView } from '@/apps/workflow/estimate-db'
import { updateVehicleFields } from '@/apps/workflow/db'
import { createRetailQBInvoice } from './retail-invoice-service'
import { correctRetailInvoiceVehicle } from './retail-vehicle-correction'
import { serviceOrders, vehicles, jobEstimates } from '@/drizzle/schema'

let db: PgliteDatabase<typeof schema>
let seq = 0
beforeAll(async () => {
  db = drizzle(new PGlite(), { schema }); holder.db = db
  const { apply } = await pushSchema(schema, db as unknown as Parameters<typeof pushSchema>[1]); await apply()
})
beforeEach(async () => {
  for (const t of CLEAR_TABLES) await db.execute(`DELETE FROM ${t}`)
  qb.writes = 0; qb.live = LIVE_QB_ITEMS; qb.invoice = null; flags.sync = true; flags.create = true
  await seedProductionCatalog(db)
})

/** A retail Job (1300 misread) with a created invoice. */
async function invoicedJob() {
  const [v] = await db.insert(vehicles).values({ make: 'GMC', model: '1300', year: '2024' }).returning()
  const [o] = await db.insert(serviceOrders).values({ orderNumber: `VC-${++seq}`, vehicleId: v.id, source: 'quick_entry', serviceType: 'retail', status: 'ready', customerName: 'Vehicle Test', services: ['Interior Detail'] }).returning()
  const est = await getOrCreateEstimate(o.id, 'Manager')
  await promoteTextServices(est.id, o.id)
  await setExplicitPrice(est.id, 12000, 'Manager')
  await recomputeEstimate(est.id)
  await prepareEstimateView(o.id, 'Manager')
  expect(await createRetailQBInvoice({ orderId: o.id, actor: 'Manager' })).toMatchObject({ ok: true })
  qb.writes = 0
  return { orderId: o.id, estimateId: est.id, vehicleId: v.id }
}
const estRow = async (id: string) => (await db.select().from(jobEstimates).where(eq(jobEstimates.id, id)))[0]
const memo = () => (qb.invoice?.CustomerMemo as { value?: string } | undefined)?.value ?? ''
const total = () => Number(qb.invoice?.TotalAmt ?? 0)

describe('correctRetailInvoiceVehicle', () => {
  it('corrects the vehicle in the invoice memo; total and charges are unchanged', async () => {
    const j = await invoicedJob()
    expect(memo()).toContain('2024 GMC 1300')
    const before = total()
    await updateVehicleFields(j.vehicleId, { model: '1500' })
    const r = await correctRetailInvoiceVehicle({ orderId: j.orderId, actor: 'Manager', writeApproved: true })
    expect(r).toMatchObject({ action: 'updated', ok: true, invoiceNumber: '100900', resendRecommended: false })
    expect(qb.writes).toBe(1)
    expect(memo()).toContain('2024 GMC 1500')
    expect(total()).toBe(before)
    expect((await estRow(j.estimateId)).qbSyncError).toBeNull()
    expect((await estRow(j.estimateId)).qbStatus).toBe('created')
  })

  it('an already-emailed invoice is corrected too and marked resend recommended (nothing is sent)', async () => {
    const j = await invoicedJob()
    await db.update(jobEstimates).set({ qbStatus: 'sent' }).where(eq(jobEstimates.id, j.estimateId))
    await updateVehicleFields(j.vehicleId, { model: '1500' })
    const r = await correctRetailInvoiceVehicle({ orderId: j.orderId, actor: 'Manager', writeApproved: true })
    expect(r).toMatchObject({ action: 'updated', resendRecommended: true })
    expect(memo()).toContain('2024 GMC 1500')
    const e = await estRow(j.estimateId)
    expect(e.qbStatus).toBe('sent')
    expect(e.qbSyncError).toMatch(/Resend recommended/)
  })

  it('never lets a price change ride along: charges differ → nothing written, flagged sync needed', async () => {
    const j = await invoicedJob()
    await setExplicitPrice(j.estimateId, 15000, 'Manager'); await recomputeEstimate(j.estimateId)
    await updateVehicleFields(j.vehicleId, { model: '1500' })
    const before = total()
    const r = await correctRetailInvoiceVehicle({ orderId: j.orderId, actor: 'Manager', writeApproved: true })
    expect(r).toMatchObject({ action: 'retail_sync_needed', reason: 'charges_differ' })
    expect(qb.writes).toBe(0)
    expect(memo()).toContain('2024 GMC 1300')
    expect(total()).toBe(before)
    const e = await estRow(j.estimateId)
    expect(e.qbSyncError).toMatch(/QuickBooks sync needed/)
    expect(e.qbStatus).toBe('created')   // lock released to where it was — still syncable by a manager
  })

  it('an invoice with a payment is never rewritten', async () => {
    const j = await invoicedJob()
    await db.update(jobEstimates).set({ qbPaymentStatus: 'paid' }).where(eq(jobEstimates.id, j.estimateId))
    await updateVehicleFields(j.vehicleId, { model: '1500' })
    const r = await correctRetailInvoiceVehicle({ orderId: j.orderId, actor: 'Manager', writeApproved: true })
    expect(r).toMatchObject({ action: 'retail_sync_needed', reason: 'paid' })
    expect(qb.writes).toBe(0)
  })

  it('a payment applied in QuickBooks that Pitt Stop has not read is never rewritten', async () => {
    const j = await invoicedJob()
    qb.invoice = { ...qb.invoice, Balance: 0 }
    await updateVehicleFields(j.vehicleId, { model: '1500' })
    const r = await correctRetailInvoiceVehicle({ orderId: j.orderId, actor: 'Manager', writeApproved: true })
    expect(r).toMatchObject({ action: 'retail_sync_needed', ok: false, reason: 'paid' })
    expect(qb.writes).toBe(0)
  })

  it('sync turned off, or the write not approved → flagged only, QuickBooks untouched', async () => {
    const j = await invoicedJob()
    await updateVehicleFields(j.vehicleId, { model: '1500' })
    flags.sync = false
    expect(await correctRetailInvoiceVehicle({ orderId: j.orderId, actor: 'Manager', writeApproved: true })).toMatchObject({ action: 'retail_sync_needed', reason: 'disabled' })
    flags.sync = true
    expect(await correctRetailInvoiceVehicle({ orderId: j.orderId, actor: 'Manager', writeApproved: false })).toMatchObject({ action: 'retail_sync_needed', reason: 'not_approved' })
    expect(qb.writes).toBe(0)
    expect((await estRow(j.estimateId)).qbSyncError).toMatch(/QuickBooks sync needed/)
  })

  it('no invoice yet → nothing to do', async () => {
    const [v] = await db.insert(vehicles).values({ make: 'GMC', model: '1300', year: '2024' }).returning()
    const [o] = await db.insert(serviceOrders).values({ orderNumber: `VC-${++seq}`, vehicleId: v.id, source: 'quick_entry', serviceType: 'retail', status: 'ready', customerName: 'X' }).returning()
    expect(await correctRetailInvoiceVehicle({ orderId: o.id, actor: 'Manager', writeApproved: true })).toMatchObject({ action: 'not_linked', ok: true })
    expect(qb.writes).toBe(0)
  })
})
