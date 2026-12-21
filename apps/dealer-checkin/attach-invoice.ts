/**
 * Invoice an existing dealer job. A stock match alone cannot prove a previous
 * write belongs to this job. Only a receipt recorded for this exact scan can.
 */
import { retryQueuedCheckIns, type RepeatApprovalGrant } from './service'
import { isDealerOrder } from '@/apps/workflow/fees'
import { findStockRepeat } from './repeat'
import { logger } from '@/platform/logger'
import { getEnvironment } from '@/apps/quickbooks/config'
import { listDealerships } from '@/apps/vehicle-entry/db'
import { getOrderWithContext, appendOrderNote } from '@/apps/workflow/db'
import { findAppendableInvoice, listInvoicesForCustomer } from '@/apps/quickbooks/invoices'
import { reconcileCustomerEmail } from '@/apps/quickbooks/customers'
import {
  resolveDealerDetailItem,
  resolveDueOnReceiptTermId,
  createDealerInvoice,
  appendDealerLine,
  getInvoiceLineDescriptions,
} from '@/apps/quickbooks/invoice-write'
import { canonicalStockKey, descriptionMatchesStockKey, formatLineDescription, STANDARD_RATE } from './rules'
import {
  createScan,
  updateScan,
  getScanByServiceOrderId,
  logScanEvent,
  getLatestScanEvent,
  claimScanForStockCheck,
} from './db'
import {
  canLinkInvoice,
  parseStockFromNotes,
  resolveDealerForOrder,
  decideAttachAction,
  type InvoiceLinkStatus,
} from './attach-rules'

const APP = 'dealer-checkin:attach'

export interface AttachInput {
  serviceOrderId: string
  /** Line rate; defaults to the dealer's configured rate, else the $200 standard. */
  rate?: number | null
  approvedBy?: string | null
  /** Test-only: allow running against a non-production QB environment. NEVER set in prod. */
  allowNonProduction?: boolean
}

export type AttachOutcome =
  | 'already_linked'
  | 'duplicate'
  | 'recovered'
  | 'appended'
  | 'created'
  | 'written_pending_link'
  | 'order_not_found'
  | 'order_inactive'
  | 'no_dealer'
  | 'no_qb_customer'
  | 'environment_blocked'
  | 'error'

export type AttachInvoiceStatus = 'linked' | 'pending' | 'failed' | 'no_charge'

export interface AttachResult {
  ok: boolean
  outcome: AttachOutcome
  serviceOrderId: string
  invoiceStatus: AttachInvoiceStatus
  invoiceNumber?: string | null
  invoiceId?: string
  action?: 'appended' | 'created' | 'recovered' | 'already_linked'
  lineAmount?: number
  dealership?: { id: string; name: string; qbCustomerId: string | null }
  stockNumber?: string
  duplicate?: { reason: string }
  warnings?: string[]
  error?: string
}

const TERMINAL = ['delivered', 'cancelled']

function today(): string {
  return new Date().toISOString().slice(0, 10)
}

export async function attachInvoiceForOrder(
  input: AttachInput,
  approval?: RepeatApprovalGrant & { stockNumber: string; dealershipId: string; rate: number },
): Promise<AttachResult> {
  const sid = input.serviceOrderId
  const base = { serviceOrderId: sid }

  // ── 1. Environment guard (before any I/O) ───────────────────────────────
  const env = getEnvironment()
  const guard = canLinkInvoice(env, input.allowNonProduction ?? false)
  if (!guard.ok) {
    logger.warn(APP, 'attach.env_blocked', { sid, env })
    return { ...base, ok: false, outcome: 'environment_blocked', invoiceStatus: 'pending', error: guard.reason }
  }

  // ── Load the Job ────────────────────────────────────────────────────────
  const order = await getOrderWithContext(sid)
  if (!order) return { ...base, ok: false, outcome: 'order_not_found', invoiceStatus: 'pending', error: 'Service order not found' }
  if (!isDealerOrder(order)) return { ...base, ok: false, outcome: 'no_dealer', invoiceStatus: 'pending', error: 'Dealer jobs only.' }
  if (TERMINAL.includes(order.status)) {
    return { ...base, ok: false, outcome: 'order_inactive', invoiceStatus: 'pending', error: `Order status "${order.status}" is terminal` }
  }

  // ── 2. Idempotency: already linked? ─────────────────────────────────────
  // A scan linked to a hand-made QuickBooks invoice (qb_invoice_external) is final regardless
  // of its sync status: this Job is already billed and must never be written to QB again.
  const existingScan = await getScanByServiceOrderId(sid)
  if (existingScan?.qbSyncStatus === 'no_charge') {
    return { ...base, ok: false, outcome: 'order_inactive', invoiceStatus: 'no_charge', error: 'This was recorded as a no-charge redo.' }
  }
  if (existingScan && (existingScan.qbSyncStatus === 'synced' || existingScan.qbInvoiceExternal || existingScan.qbInvoiceNumber)) {
    return {
      ...base, ok: true, outcome: 'already_linked', action: 'already_linked', invoiceStatus: 'linked',
      invoiceNumber: existingScan.qbInvoiceNumber, lineAmount: existingScan.rate ?? undefined,
    }
  }

  // ── Resolve dealer + vehicle line ───────────────────────────────────────
  const stock = existingScan?.stockNumber?.trim() || parseStockFromNotes(order.notes)
  if (!stock || !/[A-Za-z0-9]/.test(stock) || stock.length > 100) return { ...base, ok: false, outcome: 'error', invoiceStatus: 'pending', error: 'Add a stock number before billing this job.' }
  const dealers = await listDealerships(false)
  const dealer = existingScan?.dealershipId
    ? dealers.find(d => d.id === existingScan.dealershipId)
    : resolveDealerForOrder({ stock, customerName: order.customerName }, dealers)
  if (!dealer) {
    return { ...base, ok: false, outcome: 'no_dealer', invoiceStatus: 'pending', error: 'Could not resolve a dealership for this job (no stock prefix or matching name)' }
  }
  if (!dealer.qbCustomerId) {
    return {
      ...base, ok: false, outcome: 'no_qb_customer', invoiceStatus: 'pending',
      dealership: { id: dealer.id, name: dealer.name, qbCustomerId: null },
      error: `${dealer.name} has no QuickBooks customer mapping`,
    }
  }
  const dealership = { id: dealer.id, name: dealer.name, qbCustomerId: dealer.qbCustomerId }
  const v = order.vehicle
  const rate = existingScan?.rate ?? input.rate ?? dealer.rateDefault ?? STANDARD_RATE
  if (!Number.isSafeInteger(rate) || rate <= 0) return { ...base, ok: false, outcome: 'error', invoiceStatus: 'pending', error: 'Check the dealer price.' }
  const description = formatLineDescription({ year: v.year, make: v.make, model: v.model, color: v.color, stockNumber: stock })

  const failed = (error: string): AttachResult => ({ ...base, ok: false, outcome: 'error', invoiceStatus: 'failed', dealership, error })

  if (approval && (approval.stockNumber !== stock || approval.dealershipId !== dealer.id || approval.rate !== rate)) {
    return failed('Job details changed. Check the dealership, stock number and price before approving again.')
  }

  // Retry the SAME queued operation (including its original approval and line
  // history). A manual retry must never issue an independent second write.
  if (existingScan?.qbSyncStatus === 'queued') {
    const retry = await retryQueuedCheckIns(1, existingScan.id)
    const result = retry.details.find(d => d.scanId === existingScan.id)
    if (result?.result !== 'synced') return failed(result?.result === 'held'
      ? 'This job needs review. Check the previous charge in QuickBooks before billing again.'
      : 'The job is still queued. Check its status before retrying.')
    return { ...base, ok: true, outcome: 'recovered', action: 'recovered', invoiceStatus: 'linked',
      invoiceNumber: result.invoice, lineAmount: existingScan.rate ?? undefined, dealership }
  }
  if (existingScan?.qbSyncStatus === 'syncing' || existingScan?.status === 'checking') {
    return failed('This job is being processed. Refresh the job before trying again.')
  }
  if (existingScan?.qbSyncStatus === 'needs_review' && await getLatestScanEvent(existingScan.id, 'qb_write_intent')) {
    return failed('An earlier invoice attempt is unclear. Have a manager check the charge in QuickBooks.')
  }

  // A completed QB response is proof even when saving the final scan link failed.
  // An interrupted write without that proof must stay on hold for reconciliation.
  if (existingScan?.qbSyncStatus === 'writing') {
    const receipt = (await getLatestScanEvent(existingScan.id, 'attach_written'))?.newValue as
      { invoiceId: string; invoiceNumber: string | null } | undefined
    if (!receipt?.invoiceId) return failed('An invoice attempt is still unconfirmed. Have a manager check QuickBooks before billing.')
    await updateScan(existingScan.id, { status: 'approved', qbSyncStatus: 'synced', qbInvoiceNumber: receipt.invoiceNumber, qbSyncedAt: new Date() })
    await logScanEvent({ scanId: existingScan.id, eventType: 'invoice_recovered', actor: input.approvedBy, newValue: receipt })
    return { ...base, ...receipt, ok: true, outcome: 'recovered', action: 'recovered', invoiceStatus: 'linked', lineAmount: rate, dealership }
  }

  const attempt = await createScan({ stockNumber: stock, dealershipId: dealer.id, stockSource: 'manual_attach' })
  const scan = existingScan ?? attempt
  const claim = await claimScanForStockCheck({ scanId: attempt.id, stockKey: canonicalStockKey(stock) })
  if (claim.kind !== 'claimed') {
    await updateScan(attempt.id, { status: 'duplicate_skipped' })
    return failed('This stock number is being checked. Refresh the job before trying again.')
  }
  let started = false
  try {
    // Re-read inside the claim. A previous tap may have completed while this one waited.
    const current = await getScanByServiceOrderId(sid)
    if (current?.id !== existingScan?.id || current?.qbSyncStatus !== existingScan?.qbSyncStatus) {
      return failed('The invoice status changed. Refresh the job.')
    }
    const appendable = await findAppendableInvoice(dealership.qbCustomerId)
    const repeat = await findStockRepeat(stock, scan.id)
    if (existingScan?.qbSyncStatus === 'needs_review' && !repeat) {
      return failed('This invoice needs manual review in QuickBooks.')
    }
    if (repeat && !approval) {
      return { ...base, ok: false, outcome: 'duplicate', invoiceStatus: 'pending', dealership, stockNumber: stock, lineAmount: rate, duplicate: { reason: repeat.reason } }
    }
    if (repeat && approval) {
      await logScanEvent({ scanId: scan.id, eventType: 'repeat_approved', actor: approval.name,
        newValue: { decision: 'bill', approvedByKey: approval.key, approvedByName: approval.name,
          dealerContact: approval.dealerContact, dealershipId: dealer.id, stockKey: repeat.stockKey,
          stockNumber: stock, serviceOrderId: sid, rate, priorEvidence: repeat.evidence, operator: input.approvedBy } })
    }

    const itemId = await resolveDealerDetailItem()
    const termId = await resolveDueOnReceiptTermId()
    // Dealer billing email: fill-only-when-blank (never overwrite); never sends.
    let billEmail: string | null = null
    try {
      const rec = await reconcileCustomerEmail(dealership.qbCustomerId, dealer.billingEmail ?? null)
      billEmail = rec.billEmail
    } catch (err) {
      logger.warn(APP, 'attach.email_reconcile_failed', { sid, error: String(err) })
    }

    const action = decideAttachAction(Boolean(appendable))
    const line = { description, amount: rate, serviceDate: today() }
    const args = { itemId, line, billEmail, requestId: scan.id, customerId: dealership.qbCustomerId }
    const pending = await updateScan(scan.id, {
      serviceOrderId: sid, stockNumber: stock, dealershipId: dealer.id, rate,
      year: v.year, make: v.make, model: v.model, color: v.color,
      qbSyncStatus: 'writing', approvedAt: scan.approvedAt ?? new Date(), approvedBy: scan.approvedBy ?? input.approvedBy,
    })
    if (!pending) return failed('The dealer scan could not be saved. No invoice was written.')
    started = true
    const written = appendable
      ? await appendDealerLine({ ...args, invoiceId: appendable.id, expectedSyncToken: appendable.syncToken })
      : await createDealerInvoice({ ...args, salesTermId: termId })

    const receipt = { invoiceNumber: written.invoiceNumber, invoiceId: written.invoiceId }
    try {
      await logScanEvent({ scanId: scan.id, eventType: 'attach_written', actor: input.approvedBy, newValue: receipt })
      await updateScan(scan.id, { status: 'approved', qbInvoiceNumber: written.invoiceNumber, qbSyncStatus: 'synced', qbSyncedAt: new Date(), qbSyncError: null })
      await logScanEvent({ scanId: scan.id, eventType: 'invoice_attached', actor: input.approvedBy, newValue: { invoice: written.invoiceNumber, env } })
      await appendOrderNote(sid, `Invoice: ${written.invoiceNumber ?? written.invoiceId} (${action} ${today()})`)
    } catch (linkErr) {
      logger.error(APP, 'attach.link_failed_after_write', { sid, invoice: written.invoiceNumber, error: String(linkErr) })
      return {
        ...base, ...receipt, ok: false, outcome: 'written_pending_link', invoiceStatus: 'failed', action, lineAmount: rate, dealership,
        error: 'Invoice written. Retry to check the link before doing anything else.',
      }
    }
    return { ...base, ...receipt, ok: true, outcome: action, action, invoiceStatus: 'linked', lineAmount: rate, dealership }
  } catch (err) {
    logger.error(APP, 'attach.error', { sid, error: String(err) })
    return failed(started ? 'Invoice result unconfirmed. Check QuickBooks before billing again.' : 'Could not verify dealer billing. Retry before billing.')
  } finally {
    if (existingScan || !started) {
      await updateScan(attempt.id, { status: existingScan && started ? 'attachment' : 'duplicate_skipped' })
    } else {
      // Keep even an uncertain attempt visible to the next stock lookup.
      await updateScan(attempt.id, { status: 'approved' })
    }
  }
}

/** Read-only invoice status for a Job (for the Work Board + retry UI). */
export async function dealerInvoiceStatusForOrder(serviceOrderId: string, showApproval = false): Promise<{
  status: InvoiceLinkStatus
  repeatApproval?: { manager: string; dealerContact: string }
  invoiceNumber: string | null
}> {
  const scan = await getScanByServiceOrderId(serviceOrderId)
  const { mapInvoiceStatus } = await import('./attach-rules')
  const status = { status: mapInvoiceStatus(scan), invoiceNumber: scan?.qbInvoiceNumber ?? null }
  if (!showApproval || !scan) return status
  const approval = await getLatestScanEvent(scan.id, 'repeat_approved')
  const contact = (approval?.newValue as { dealerContact?: unknown } | null)?.dealerContact
  if (!approval?.actor || typeof contact !== 'string') return status
  return { ...status, repeatApproval: { manager: approval.actor, dealerContact: contact } }
}

/**
 * Read-only LIVE verification: fetch the linked invoice back from QuickBooks and
 * confirm the job's stock line is actually on it (proves the write, not just the
 * DB linkage). Returns null when the job has no linked invoice yet.
 */
export async function verifyInvoiceLineForOrder(serviceOrderId: string): Promise<{
  invoiceNumber: string | null
  invoiceId: string | null
  hasStockLine: boolean
  matchedLine: string | null
  lines: string[]
} | null> {
  const scan = await getScanByServiceOrderId(serviceOrderId)
  if (!scan?.qbInvoiceNumber || !scan.dealershipId) return null
  const dealers = await listDealerships(false)
  const dealer = dealers.find((d) => d.id === scan.dealershipId)
  if (!dealer?.qbCustomerId) return null
  const invoices = await listInvoicesForCustomer(dealer.qbCustomerId)
  const match = invoices.find((inv) => inv.docNumber === scan.qbInvoiceNumber)
  if (!match) {
    return { invoiceNumber: scan.qbInvoiceNumber, invoiceId: null, hasStockLine: false, matchedLine: null, lines: [] }
  }
  const lines = await getInvoiceLineDescriptions(match.id)
  const key = canonicalStockKey(scan.stockNumber)
  const matchedLine = lines.find(line => descriptionMatchesStockKey(line, key)) ?? null
  return { invoiceNumber: scan.qbInvoiceNumber, invoiceId: match.id, hasStockLine: Boolean(matchedLine), matchedLine, lines }
}
