/**
 * Vehicle correction for a Job (manager/admin only). Fixes a wrong OCR read from the
 * Work Board without recreating the Job:
 *   - updates the canonical vehicle (drives Work Board + Job detail),
 *   - updates the linked dealer scan (keeps the snapshot + QB source consistent),
 *   - for a dealer Job with a synced invoice, updates ONLY that line's description on
 *     the existing QuickBooks invoice (exact DocNumber + line Id), never a new invoice,
 *   - records old→new + actor + timestamp + QB outcome in the audit trail.
 * If QB can't be confidently updated, Pitt Stop is corrected locally and the scan is
 * flagged "needs_review" — it never writes to the wrong invoice.
 */
import { NextResponse } from 'next/server'
import { getDb } from '@/platform/db'
import { eq } from 'drizzle-orm'
import { getOrderWithContext, updateVehicleFields, logEvent } from '@/apps/workflow/db'
import { getEstimateRow, flagQbSyncNeededIfInvoiced } from '@/apps/workflow/estimate-db'
import { jobEstimates, serviceOrders } from '@/apps/workflow/schema'
import { authenticatedActorFromRequest } from '@/apps/auth/employee-guard'
import { getScanByServiceOrderId, updateScan, logScanEvent } from '@/apps/dealer-checkin/db'
import { correctedLineDescription, diffVehicle, qbSyncDecision, replaceStockInNotes, resolveColorEdit, stockLineToken, type VehicleFields } from '@/apps/dealer-checkin/correction'
import { updateDealerLineByDescription } from '@/apps/quickbooks/invoice-write'
import { getEnvironment } from '@/apps/quickbooks/config'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const clean = (v: unknown): string | null => { const s = (v == null ? '' : String(v)).trim(); return s || null }

// Prefill: current editable values + whether this Job is a dealer/QB-linked Job.
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const order = await getOrderWithContext(id)
  if (!order) return NextResponse.json({ error: 'Job not found' }, { status: 404 })
  const scan = await getScanByServiceOrderId(id)
  return NextResponse.json({
    year: order.vehicle.year, make: order.vehicle.make, model: order.vehicle.model, vin: order.vehicle.vin,
    color: scan?.color ?? order.vehicle.color,   // dealer: the color the invoice line was written with
    stockNumber: scan?.stockNumber ?? null,
    isDealer: !!scan,
    qbLinked: !!((scan?.qbLineId || stockLineToken(scan?.stockNumber)) && scan?.qbInvoiceNumber && scan?.qbSyncStatus === 'synced' && !scan?.qbInvoiceExternal),
  })
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const actor = await authenticatedActorFromRequest(req)
  if (!actor || (actor.role !== 'manager' && actor.role !== 'admin')) {
    return NextResponse.json({ error: 'Only a manager or admin can correct vehicle info.' }, { status: 403 })
  }

  const order = await getOrderWithContext(id)
  if (!order) return NextResponse.json({ error: 'Job not found' }, { status: 404 })
  const scan = await getScanByServiceOrderId(id)

  const body = await req.json().catch(() => ({})) as VehicleFields
  const oldF: VehicleFields = { year: order.vehicle.year, make: order.vehicle.make, model: order.vehicle.model, vin: order.vehicle.vin, stockNumber: scan?.stockNumber ?? null }
  const newF: VehicleFields = {
    year: clean(body.year), make: clean(body.make), model: clean(body.model), vin: clean(body.vin),
    stockNumber: scan ? clean(body.stockNumber) : null,   // stock only applies to dealer Jobs
  }

  // Color is editable on every Job. It is NOT part of VehicleFields/diffVehicle: on a RETAIL
  // Job it is not in the QB CustomerMemo, so a color change must never flag QuickBooks
  // sync-needed. On a DEALER Job it IS in the invoice line ("YEAR MAKE MODEL COLOR #STOCK"),
  // so it flows through the line description below and corrects that one line.
  const colorEdit = resolveColorEdit({ submitted: (body as { color?: unknown }).color, scanColor: scan?.color, vehicleColor: order.vehicle.color })
  const colorChanged = colorEdit.changed
  const diff = diffVehicle(oldF, newF)
  if (diff.changed.length === 0 && !colorChanged) {
    return NextResponse.json({ ok: true, order, qb: { action: 'no_change' }, changed: [] })
  }

  // 1) Canonical vehicle — instantly updates the Work Board card + Job detail. A changed color
  // is applied in the same in-place update.
  await updateVehicleFields(order.vehicle.id, {
    year: newF.year, make: newF.make, model: newF.model, vin: newF.vin,
    ...(colorChanged ? { color: colorEdit.newColor } : {}),
  })

  // 2) Dealer scan (if any) + 3) QuickBooks line, using exact identifiers only.
  let qb: { action: string; ok: boolean; reason?: string; invoiceNumber?: string | null } = { action: 'not_linked', ok: true }
  if (scan) {
    await updateScan(scan.id, { year: newF.year, make: newF.make, model: newF.model, vin: newF.vin, stockNumber: newF.stockNumber, ...(colorChanged ? { color: colorEdit.newColor } : {}) })
    // The Work Board card + Job notes show the stock from the notes text ("Stock: X | …") —
    // keep it in step with the scan, or the card goes on showing the misread stock.
    if (diff.changed.includes('stockNumber')) {
      const nextNotes = replaceStockInNotes(order.notes, newF.stockNumber)
      if (nextNotes !== null && nextNotes !== order.notes) {
        await getDb().update(serviceOrders).set({ notes: nextNotes, updatedAt: new Date() }).where(eq(serviceOrders.id, id))
      }
    }
    const decision = qbSyncDecision({
      qbLineId: scan.qbLineId, qbInvoiceNumber: scan.qbInvoiceNumber, qbSyncStatus: scan.qbSyncStatus,
      qbInvoiceExternal: scan.qbInvoiceExternal, oldStockNumber: oldF.stockNumber,
      oldDescription: correctedLineDescription(oldF, colorEdit.oldColor), newDescription: correctedLineDescription(newF, colorEdit.newColor),
    })
    if (decision === 'update') {
      const needsApproval = getEnvironment() === 'production' && req.headers.get('x-qb-write-approved') !== 'true'
      if (needsApproval) {
        await updateScan(scan.id, { qbSyncStatus: 'needs_review', qbSyncError: 'vehicle correction: QuickBooks write not approved' })
        qb = { action: 'needs_review', ok: false, reason: 'not_approved' }
      } else {
        const res = await updateDealerLineByDescription({ invoiceNumber: scan.qbInvoiceNumber!, lineId: scan.qbLineId, stockToken: stockLineToken(oldF.stockNumber), description: correctedLineDescription(newF, colorEdit.newColor) })
        if (res.ok) {
          await updateScan(scan.id, { qbSyncStatus: 'synced', qbSyncError: null, qbSyncedAt: new Date() })
          qb = { action: 'updated', ok: true, invoiceNumber: res.invoiceNumber ?? scan.qbInvoiceNumber }
        } else {
          await updateScan(scan.id, { qbSyncStatus: 'needs_review', qbSyncError: `vehicle correction: ${res.reason ?? 'qb_error'} ${res.error ?? ''}`.trim().slice(0, 500) })
          qb = { action: 'needs_review', ok: false, reason: res.reason }
        }
      }
    } else {
      qb = { action: decision, ok: true }   // 'not_linked' or 'no_change'
    }
    // Dealer-scan audit (old/new/actor + QB outcome).
    await logScanEvent({ scanId: scan.id, eventType: 'corrected', actor: actor.name, oldValue: { ...diff.old, ...(colorChanged ? { color: colorEdit.oldColor } : {}) }, newValue: { ...diff.new, ...(colorChanged ? { color: colorEdit.newColor } : {}) }, note: `vehicle correction · qb=${qb.action}` })
  } else {
    // Retail Job: if a retail QuickBooks invoice already exists, the vehicle (which lives in
    // the invoice CustomerMemo) is now stale. Retail QB update isn't built yet — flag
    // "QuickBooks sync needed" (surfaced in the Invoice Draft) rather than silently diverge.
    // Only a QB-payload field (Y/M/M/VIN) makes the invoice stale — a color-only change does
    // NOT (color is not in the CustomerMemo), so it must not flag retail sync-needed.
    const est = await getEstimateRow(id)
    if (est?.qbInvoiceId && diff.changed.length > 0) {
      await getDb().update(jobEstimates).set({ qbSyncError: 'QuickBooks sync needed — vehicle changed after invoice was created.', updatedAt: new Date() }).where(eq(jobEstimates.id, est.id))
      qb = { action: 'retail_sync_needed', ok: true, invoiceNumber: est.qbInvoiceNumber }
    } else if (est?.qbStatus === 'linked' && diff.changed.length > 0 && await flagQbSyncNeededIfInvoiced(id, 'the vehicle changed')) {
      // On a shared invoice (applied): its vehicle header/memo is now stale on the anchor's invoice.
      qb = { action: 'retail_sync_needed', ok: true, invoiceNumber: null }
    }
  }

  // 4) Job audit event — never hard-deletes history. Color is tracked separately from the
  // vehicle diff (see above).
  const changedAll = [...diff.changed, ...(colorChanged ? ['color'] : [])]
  const colorNote = colorChanged ? { color: { old: colorEdit.oldColor, new: colorEdit.newColor } } : {}
  await logEvent({ serviceOrderId: id, eventType: 'vehicle_corrected', employeeName: actor.name, note: JSON.stringify({ changed: changedAll, old: diff.old, new: diff.new, ...colorNote, qb: qb.action }) })

  const updated = await getOrderWithContext(id)
  return NextResponse.json({ ok: true, order: updated, qb, changed: changedAll })
}
