/**
 * Retail vehicle correction → the linked QuickBooks invoice.
 *
 * A retail invoice shows the vehicle (Year Make Model / VIN) in its customer-facing memo, so a
 * corrected vehicle leaves that memo stale. This runs the ONE existing retail Sync in its
 * details-only mode: it writes only when the charge lines in QuickBooks already equal this Job's
 * (so nothing but the memo can change) and otherwise falls back to the "QuickBooks sync needed"
 * flag for a manager to review on the Invoice Draft. It never creates, sends, or re-prices an
 * invoice, and a failure here never fails the vehicle correction itself.
 */
import { getDb } from '@/platform/db'
import { eq } from 'drizzle-orm'
import { jobEstimates } from '@/apps/workflow/schema'
import { getEstimateRow, flagQbSyncNeededIfInvoiced } from '@/apps/workflow/estimate-db'
import { retailQbEnabled, retailQbSyncEnabled } from '@/apps/settings/db'
import { syncRetailQBInvoice } from './retail-invoice-service'
import { logger } from '@/platform/logger'

const APP = 'quickbooks:retail-vehicle-correction'

export interface RetailVehicleQbOutcome {
  /** updated = invoice corrected · retail_sync_needed = flagged for review · not_linked = no invoice. */
  action: 'updated' | 'retail_sync_needed' | 'not_linked'
  ok: boolean
  /** Why the invoice was not updated (a Sync block code, or 'disabled' / 'not_approved' / 'shared_member'). */
  reason?: string
  invoiceNumber?: string | null
  /** The invoice had already been emailed and its memo changed — the customer's copy is older. */
  resendRecommended?: boolean
}

const SYNC_NEEDED = 'QuickBooks sync needed — vehicle changed after invoice was created.'

export async function correctRetailInvoiceVehicle(params: {
  orderId: string
  actor: string | null
  /** False when a production QuickBooks write was not explicitly approved by the caller. */
  writeApproved: boolean
}): Promise<RetailVehicleQbOutcome> {
  const { orderId, actor } = params
  const est = await getEstimateRow(orderId)
  if (!est?.qbInvoiceId) {
    // Billed on another Job's shared invoice: that invoice is updated from its own Job — flag it.
    if (est?.qbStatus === 'linked' && await flagQbSyncNeededIfInvoiced(orderId, 'the vehicle changed')) {
      return { action: 'retail_sync_needed', ok: true, reason: 'shared_member', invoiceNumber: null }
    }
    return { action: 'not_linked', ok: true }
  }
  const invoiceNumber = est.qbInvoiceNumber
  const flag = async (reason: string): Promise<RetailVehicleQbOutcome> => {
    await getDb().update(jobEstimates).set({ qbSyncError: SYNC_NEEDED, updatedAt: new Date() }).where(eq(jobEstimates.id, est.id))
    return { action: 'retail_sync_needed', ok: true, reason, invoiceNumber }
  }

  if (!params.writeApproved) return flag('not_approved')
  const [syncOn, createOn] = await Promise.all([retailQbSyncEnabled(), retailQbEnabled()])
  if (!syncOn || !createOn) return flag('disabled')

  try {
    // confirmSent: an already-emailed invoice may take this details-only change; Sync then marks it
    // "Resend recommended" and never emails anything itself.
    const r = await syncRetailQBInvoice({ orderId, actor, confirmSent: true, detailsOnly: true })
    if (r.ok) return { action: 'updated', ok: true, invoiceNumber: r.invoiceNumber ?? invoiceNumber, resendRecommended: !!r.alreadySent && !r.noop }
    // Sync already recorded its own, more specific state for these — don't overwrite it.
    if (r.needsReview || r.block === 'sync_failed' || r.block === 'total_mismatch') {
      return { action: 'retail_sync_needed', ok: false, reason: r.block, invoiceNumber }
    }
    return flag(r.block ?? 'blocked')
  } catch (e) {
    logger.error(APP, 'failed', { orderId, error: String((e as Error)?.message ?? e) })
    return flag('error')
  }
}
