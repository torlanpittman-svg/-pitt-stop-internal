/**
 * Dealer check-in orchestration.
 *
 * One call turns a confirmed tag scan into: a QuickBooks invoice line (appended
 * to the dealership's open, not-yet-sent invoice, or a new invoice) and a Work
 * Board service order — with duplicate protection, the $125 pricing prompt, and
 * a full audit trail. QuickBooks is the source of truth: the target invoice is
 * resolved by a LIVE read every time, never a cached batch status.
 *
 * Nothing is written until this runs (the preview never mutates). On production,
 * the calling route must gate this behind owner approval; on sandbox it runs free.
 *
 * REPEAT STOCK RULE: a full stock number that was serviced before — at any dealership, of any
 * age, regardless of VIN — is never billed again without a manager's approval. The approval is a
 * separate, SERVER-ONLY argument (set by the route after an individual manager PIN); nothing in
 * the request body (force, role, approvedBy, …) can stand in for it. See ./repeat.ts.
 */
import { logger } from '@/platform/logger'
import { listDealerships } from '@/apps/vehicle-entry/db'
import { findOrCreateVehicle, createServiceOrder, findActiveOrderByVin } from '@/apps/workflow/db'
import { findAppendableInvoice } from '@/apps/quickbooks/invoices'
import { reconcileCustomerEmail } from '@/apps/quickbooks/customers'
import {
  resolveDealerDetailItem,
  resolveDueOnReceiptTermId,
  createDealerInvoice,
  appendDealerLine,
} from '@/apps/quickbooks/invoice-write'
import {
  extractStockPrefix,
  pickDealer,
  formatLineDescription,
  decidePricing,
  canonicalStockKey,
  decideQueuedRetry,
  clampText,
  normalizeYear,
  SCAN_TEXT_LIMITS as L,
  STANDARD_RATE,
} from './rules'
import {
  createScan, updateScan, logScanEvent, listQueuedScans, listImagesToCleanup, getScan,
  claimScanForStockCheck, claimQueuedScanForSync, releaseQueuedScanSync, releaseStaleClaims, getLatestScanEvent,
} from './db'
import type { DealerScanRow } from './db'
import {
  findStockRepeat, lookupStockHistory, describeStockRepeat,
  StockHistoryError, STOCK_HISTORY_UNAVAILABLE, STOCK_REQUIRED,
  type StockHistory, type StockRepeat,
} from './repeat'
import { deletePhoto } from '@/platform/blob'

/** Original tag images are kept this many days, then auto-deleted by the cron. */
export const IMAGE_RETENTION_DAYS = Number(process.env.IMAGE_RETENTION_DAYS ?? 90)

/** Delete the stored Blob image for a scan and mark it deleted (idempotent). */
async function purgeScanImage(scan: DealerScanRow, reason: string): Promise<boolean> {
  if (!scan.photoUrl) return false
  await deletePhoto(scan.photoUrl)
  await updateScan(scan.id, { photoUrl: null, imageDeletedAt: new Date() })
  await logScanEvent({ scanId: scan.id, eventType: 'image_deleted', note: reason })
  return true
}

/** Retention cleanup: delete images past the retention window or marked reviewed. */
export async function cleanupDealerImages(): Promise<{ deleted: number; errors: number }> {
  const scans = await listImagesToCleanup(IMAGE_RETENTION_DAYS)
  let deleted = 0, errors = 0
  for (const s of scans) {
    try {
      if (await purgeScanImage(s, s.imageReviewedAt ? 'reviewed' : `retention/${IMAGE_RETENTION_DAYS}d`)) deleted++
    } catch (err) {
      errors++
      logger.warn(APP, 'image_cleanup_failed', { scanId: s.id, error: String(err) })
    }
  }
  return { deleted, errors }
}

/** Admin "mark reviewed": flag the scan reviewed and delete its image now. */
export async function reviewScanImage(scanId: string): Promise<{ ok: boolean; deleted: boolean }> {
  const scan = await getScan(scanId)
  if (!scan) return { ok: false, deleted: false }
  await updateScan(scanId, { imageReviewedAt: new Date() })
  const deleted = await purgeScanImage(scan, 'reviewed').catch(() => false)
  return { ok: true, deleted }
}

const APP = 'dealer-checkin:service'

export interface CheckInInput {
  vin?:             string | null
  vinSource?:       string | null
  vinConfidence?:   number | null
  stockNumber?:     string | null
  stockSource?:     string | null
  stockConfidence?: number | null
  year?:            string | null
  make?:            string | null
  model?:           string | null
  color?:           string | null
  tagColor?:        string | null
  photoUrl?:        string | null
  cropUrl?:         string | null
  /** sha-256 of the original image bytes (dedup) + raw OCR output (audit only). */
  imageHash?:       string | null
  rawOcr?:          unknown
  /** OCR values before the employee's edits — recorded to the audit trail. */
  ocrValues?:       Record<string, unknown> | null
  dealershipId?:    string | null
  /** OCR/stock-derived dealer at scan time — recorded when the operator overrides it. */
  ocrDealershipId?:   string | null
  ocrDealershipName?: string | null
  /** Client idempotency key for this scan attempt (correlation / dedupe tracing). */
  clientRequestId?:   string | null
  /** Explicit rate — required when a pricing prompt is triggered. */
  rate?:            number | null
  approvedBy?:      string | null
  dataType?:        'production' | 'pilot' | 'test'
  /**
   * Skip the "VIN already on the Work Board" safety check ONLY. It never overrides the
   * repeat-stock rule — a repeat stock needs the server-side manager approval, whatever this says.
   */
  force?:           boolean
  /**
   * No-charge redo of a REPEAT stock: the vehicle goes on the Work Board, but nothing is written
   * to QuickBooks and nothing is queued (scan qb_sync_status = 'no_charge'). Refused for a stock
   * with no history. Needs no manager approval because no money moves; it is always audited.
   */
  noCharge?:        boolean
  /** Client-measured time from camera-ready to confirm, for instrumentation. */
  scanDurationMs?:  number | null
  /** Operational urgency set at check-in (defaults Normal). Visual/sort only. */
  urgent?:          boolean
}

/**
 * A manager's approval to bill a repeat stock again. SERVER-ONLY: built by the route from an
 * individual manager PIN and passed as the second argument of checkInDealerVehicle — never read
 * from the request body, and the PIN itself never reaches this module.
 */
export interface RepeatApprovalGrant {
  /** Manager identity key (e.g. "tony"). */
  key:  string
  name: string
  /** Who at the dealership authorized the second charge. */
  dealerContact: string
}

export type CheckInOutcome =
  | 'created_invoice'
  | 'appended'
  | 'queued'
  | 'no_charge'
  | 'pricing_prompt_required'
  | 'duplicate'
  | 'no_dealer'
  | 'error'

/**
 * Why a check-in was held (outcome 'duplicate' → HTTP 409).
 *  - 'repeat'     the full stock number was serviced before → manager approval (or a no-charge redo)
 *  - 'vin_active' this VIN is on the Work Board right now (separate safety; not the repeat rule)
 */
export interface DuplicateInfo {
  kind:   'repeat' | 'vin_active'
  reason: string
  existingInvoiceNumber?: string | null
  existingOrderId?: string
  lastServiceDate?: string | null
  dealerName?: string | null
  amount?: number | null
}

export interface CheckInResult {
  ok:        boolean
  outcome:   CheckInOutcome
  scanId:    string
  dealership?: { id: string; name: string; qbCustomerId: string | null }
  pricing?:  { promptRequired: boolean; signals: string[]; standardRate: number; newVehicleRate: number }
  invoice?:  { id: string; number: string | null; action: 'created' | 'appended'; lineCount: number; rate: number }
  serviceOrderId?: string
  vehicleId?: string
  duplicate?: DuplicateInfo
  /** true when this is the saved result of an earlier submit with the same clientRequestId. */
  replayed?: boolean
  warnings?: string[]
  error?:    string
}

const text = (v: unknown): string | null => (typeof v === 'string' ? v : null)

/**
 * Keep ONLY the known scan fields, clamped/normalized to their dealer_scans column limits BEFORE
 * any write, so the same clean values land in both the scan record and the QB invoice line.
 * Prevents "value too long" INSERT failures from OCR/VIN/typed overflow (notably a merged year
 * like "20268" vs year varchar(4)). Anything else a caller attached (role, approval, a PIN, …) is
 * dropped here, so it can neither influence the check-in nor leak into the audit trail.
 */
function sanitizeCheckInInput(input: CheckInInput): CheckInInput {
  return {
    vin:             clampText(text(input.vin), L.vin),
    vinSource:       clampText(text(input.vinSource), L.vinSource),
    vinConfidence:   input.vinConfidence ?? null,
    stockNumber:     clampText(text(input.stockNumber), L.stockNumber),
    stockSource:     clampText(text(input.stockSource), L.stockSource),
    stockConfidence: input.stockConfidence ?? null,
    year:            normalizeYear(text(input.year)),
    make:            clampText(text(input.make), L.make),
    model:           clampText(text(input.model), L.model),
    color:           clampText(text(input.color), L.color),
    tagColor:        clampText(text(input.tagColor), L.tagColor),
    photoUrl:        text(input.photoUrl),
    cropUrl:         text(input.cropUrl),
    imageHash:       text(input.imageHash),
    rawOcr:          input.rawOcr,
    ocrValues:       input.ocrValues && typeof input.ocrValues === 'object' ? input.ocrValues : null,
    dealershipId:    text(input.dealershipId),
    // `undefined` (not sent) and null (sent, no OCR dealer) mean different things to the audit trail.
    ...(input.ocrDealershipId !== undefined && { ocrDealershipId: text(input.ocrDealershipId) }),
    ocrDealershipName: text(input.ocrDealershipName),
    clientRequestId: clampText(text(input.clientRequestId)?.trim() || null, 200),
    rate:            typeof input.rate === 'number' ? input.rate : null,
    approvedBy:      clampText(text(input.approvedBy), L.approvedBy),
    dataType:        input.dataType === 'pilot' || input.dataType === 'test' ? input.dataType : 'production',
    force:           input.force === true,
    noCharge:        input.noCharge === true,
    scanDurationMs:  typeof input.scanDurationMs === 'number' ? input.scanDurationMs : null,
    urgent:          input.urgent === true,
  }
}

/** A usable approval has all three parts; anything less is treated as NO approval. */
function validApproval(a: RepeatApprovalGrant | null | undefined): RepeatApprovalGrant | null {
  if (!a || typeof a !== 'object') return null
  const key = text(a.key)?.trim(), name = text(a.name)?.trim(), dealerContact = text(a.dealerContact)?.trim()
  if (!key || !name || !dealerContact) return null
  return { key: key.slice(0, 100), name: name.slice(0, 200), dealerContact: dealerContact.slice(0, 200) }
}

function duplicateFromRepeat(repeat: StockRepeat): DuplicateInfo {
  return {
    kind: 'repeat', reason: repeat.reason,
    existingInvoiceNumber: repeat.existingInvoiceNumber, existingOrderId: repeat.existingOrderId,
    lastServiceDate: repeat.lastServiceDate, dealerName: repeat.dealerName, amount: repeat.amount,
  }
}

/** Short support/correlation reference — safe to show a user, logged alongside the cause. */
function genRef(): string {
  return Math.random().toString(36).slice(2, 8).toUpperCase()
}

/**
 * Unwrap the REAL Postgres error from a drizzle DrizzleQueryError. Its `.message`
 * is a generic "Failed query: … params: …" wrapper that contains the SQL and the
 * bound params (raw OCR / base64 / ids) and must NEVER reach a user or a log; the
 * actual driver error (clean message + SQLSTATE) is on `.cause`.
 */
function pgCause(err: unknown): { message: string | null; code: string | null; column: string | null; constraint: string | null; table: string | null } {
  const e = err as { cause?: unknown }
  const c = (e && typeof e === 'object' && e.cause ? e.cause : err) as
    { message?: string; code?: string; column?: string; constraint?: string; table?: string }
  return {
    message: c?.message ?? null, code: c?.code ?? null,
    column: c?.column ?? null, constraint: c?.constraint ?? null, table: c?.table ?? null,
  }
}

async function resolveDealer(input: CheckInInput) {
  const all = await listDealerships(false)
  // Explicit dealer wins; otherwise longest matching stock_prefix (multi-char "AP" →
  // Purdy Mazda; identical to the old first-letter match for single-letter dealers).
  return pickDealer(input, all)
}

export interface CheckInPreview {
  ok:          boolean
  dealership:  { id: string; name: string; qbCustomerId: string | null } | null
  vehicle:     { year?: string | null; make?: string | null; model?: string | null; color?: string | null; vin?: string | null; stockNumber?: string | null }
  linePreview: string
  pricing:     { promptRequired: boolean; signals: string[]; standardRate: number; newVehicleRate: number; defaultRate: number }
  invoiceTarget: { action: 'append' | 'create'; invoiceNumber?: string | null; invoiceId?: string }
  duplicate:   DuplicateInfo | null
  warnings:    string[]
}

/**
 * Read-only preview for the confirmation screen. Resolves dealer, pricing,
 * duplicate status, and the target invoice WITHOUT writing anything to
 * QuickBooks or the database. The UI calls this to render the preview, then
 * calls checkInDealerVehicle on "Looks Good".
 *
 * Runs the SAME all-time repeat-stock check as the confirm (findStockRepeat). If stock history
 * cannot be read it THROWS StockHistoryError (safe message) rather than showing a clear preview.
 */
export async function previewDealerCheckIn(input: CheckInInput): Promise<CheckInPreview> {
  input = sanitizeCheckInInput(input)
  const warnings: string[] = []
  const dealer = await resolveDealer(input)
  const pricing = decidePricing({ stockNumber: input.stockNumber, tagColor: input.tagColor })
  const linePreview = formatLineDescription(input)
  const vehicle = { year: input.year, make: input.make, model: input.model, color: input.color, vin: input.vin, stockNumber: input.stockNumber }

  if (!dealer) {
    const prefix = extractStockPrefix(input.stockNumber)
    warnings.push(prefix ? `No dealership for stock prefix "${prefix}"` : 'No stock number — pick a dealership')
    return { ok: false, dealership: null, vehicle, linePreview,
      pricing: { ...pricing }, invoiceTarget: { action: 'create' }, duplicate: null, warnings }
  }
  const dealership = { id: dealer.id, name: dealer.name, qbCustomerId: dealer.qbCustomerId ?? null }
  if (!input.stockNumber || !canonicalStockKey(input.stockNumber)) {
    warnings.push(STOCK_REQUIRED)
    return { ok: false, dealership, vehicle, linePreview,
      pricing: { ...pricing }, invoiceTarget: { action: 'create' }, duplicate: null, warnings }
  }
  if (!dealer.qbCustomerId) {
    warnings.push(`${dealer.name} has no QuickBooks customer mapping`)
    return { ok: false, dealership, vehicle, linePreview,
      pricing: { ...pricing }, invoiceTarget: { action: 'create' }, duplicate: null, warnings }
  }

  // Duplicate (read-only). The all-time repeat-stock check comes first and is never masked by
  // the VIN check; a history read failure throws (fail closed) instead of previewing "clear".
  const repeat = await findStockRepeat(input.stockNumber)
  let duplicate: CheckInPreview['duplicate'] = repeat ? duplicateFromRepeat(repeat) : null
  if (!duplicate && input.vin) {
    const activeOrder = await findActiveOrderByVin(input.vin)
    if (activeOrder) duplicate = { kind: 'vin_active', reason: `VIN ${input.vin} already on the Work Board`, existingOrderId: activeOrder.id }
  }

  // Target invoice (live read)
  const appendable = await findAppendableInvoice(dealer.qbCustomerId)
  const invoiceTarget = appendable
    ? { action: 'append' as const, invoiceNumber: appendable.docNumber, invoiceId: appendable.id }
    : { action: 'create' as const }

  return { ok: !duplicate, dealership, vehicle, linePreview, pricing: { ...pricing }, invoiceTarget, duplicate, warnings }
}

/**
 * Confirm a dealer check-in.
 *
 * `approval` is the manager's go-ahead to bill a REPEAT stock again. It must come from the
 * server (the route, after validating an individual manager PIN) — never from the request body.
 * Without it a repeat stock returns outcome 'duplicate' with NO QuickBooks write, NO Work Board
 * Job and NO queue entry, whatever else the input says. With `input.noCharge` a repeat goes on
 * the Work Board with no QuickBooks write at all.
 *
 * Concurrency: before history is examined, the scan atomically claims its stock number across
 * all servers ('pending' → 'checking'), so a double tap, two devices, or a replayed approval can
 * never both bill. Every exit path below leaves 'checking'.
 */
export async function checkInDealerVehicle(input: CheckInInput, approval?: RepeatApprovalGrant): Promise<CheckInResult> {
  input = sanitizeCheckInInput(input)
  const grant = validApproval(approval)
  const noCharge = input.noCharge === true
  const dataType = input.dataType ?? 'production'

  // ── 1. Record the scan (pending) ──────────────────────────────────────────
  // The INSERT is wrapped so a DB failure surfaces the REAL Postgres error
  // (e.g. "value too long for type character varying(4)") instead of an opaque
  // "Failed query: insert into dealer_scans", and never crashes the request.
  let scan: DealerScanRow
  try {
    scan = await createScan({
      dealershipId:    input.dealershipId ?? null,
      vin:             input.vin ?? null,
      vinSource:       input.vinSource ?? null,
      vinConfidence:   input.vinConfidence ?? null,
      stockNumber:     input.stockNumber ?? null,
      stockSource:     input.stockSource ?? null,
      stockConfidence: input.stockConfidence ?? null,
      year:            input.year ?? null,
      make:            input.make ?? null,
      model:           input.model ?? null,
      color:           input.color ?? null,
      tagColor:        input.tagColor ?? null,
      photoUrl:        input.photoUrl ?? null,
      cropUrl:         input.cropUrl ?? null,
      imageHash:       input.imageHash ?? null,
      rawOcr:          (input.rawOcr ?? null) as never,
      dataType,
      status:          'pending',
    })
  } catch (err) {
    const ref = genRef()
    const pg = pgCause(err)  // real Postgres message + SQLSTATE (never the wrapper/params)
    logger.error(APP, 'checkin.scan_insert_failed', {
      ref,
      pgCode: pg.code, pgMessage: pg.message,
      column: pg.column, constraint: pg.constraint, table: pg.table,
      fieldLengths: {
        year: input.year?.length ?? null, make: input.make?.length ?? null,
        model: input.model?.length ?? null, color: input.color?.length ?? null,
        stock: input.stockNumber?.length ?? null, vin: input.vin?.length ?? null,
        rawOcrBytes: input.rawOcr != null ? JSON.stringify(input.rawOcr).length : 0,
      },
    })
    // Clean, non-sensitive message for the phone — no SQL, params, OCR, or ids.
    return {
      ok: false, outcome: 'error', scanId: '',
      error: `Could not record the scan. Please retry or contact support. Reference: ${ref}`,
    }
  }
  await logScanEvent({ scanId: scan.id, eventType: 'scanned', actor: input.approvedBy ?? null, newValue: { stockNumber: input.stockNumber, vin: input.vin, clientRequestId: input.clientRequestId ?? null } })

  // Record what the employee changed from the OCR output (audit only).
  if (input.ocrValues) {
    const confirmed: Record<string, unknown> = {
      stockNumber: input.stockNumber, year: input.year, make: input.make,
      model: input.model, color: input.color, rate: input.rate,
    }
    const diff: Record<string, { from: unknown; to: unknown }> = {}
    for (const k of Object.keys(confirmed)) {
      const before = (input.ocrValues as Record<string, unknown>)[k] ?? null
      const after = confirmed[k] ?? null
      if (String(before ?? '') !== String(after ?? '')) diff[k] = { from: before, to: after }
    }
    if (Object.keys(diff).length > 0) {
      await logScanEvent({ scanId: scan.id, eventType: 'edited', actor: input.approvedBy ?? null, oldValue: input.ocrValues, newValue: diff })
    }
  }

  const fail = async (outcome: CheckInOutcome, patch: Partial<CheckInResult>, note: string): Promise<CheckInResult> => {
    await updateScan(scan.id, { status: outcome === 'duplicate' ? 'duplicate_skipped' : 'error', qbSyncError: note })
    await logScanEvent({ scanId: scan.id, eventType: outcome === 'duplicate' ? 'duplicate_detected' : 'error', note })
    return { ok: false, outcome, scanId: scan.id, ...patch }
  }

  /** true once QuickBooks has accepted this check-in's line. */
  let qbWritten = false
  try {
    // ── 2. A stock number is required before anything can be billed ───────
    const stockKey = canonicalStockKey(input.stockNumber)
    if (!stockKey) return await fail('error', { error: STOCK_REQUIRED }, 'missing stock number')
    // An approval is only replay-safe when it is tied to one check-in attempt.
    if (grant && !input.clientRequestId) {
      return await fail('error', { error: 'This approval could not be tied to a single check-in. Refresh the page and scan the vehicle again.' }, 'approval without clientRequestId')
    }

    // ── 2b. Resolve dealership ────────────────────────────────────────────
    const dealer = await resolveDealer(input)
    if (!dealer) {
      const prefix = extractStockPrefix(input.stockNumber)
      return await fail('no_dealer', {}, prefix ? `No dealership for stock prefix "${prefix}"` : 'No stock number or dealership')
    }
    if (!dealer.qbCustomerId) {
      return await fail('error', { dealership: { id: dealer.id, name: dealer.name, qbCustomerId: null } }, `${dealer.name} has no QuickBooks customer mapping`)
    }
    const dealership = { id: dealer.id, name: dealer.name, qbCustomerId: dealer.qbCustomerId }

    // The confirmed (possibly operator-overridden) dealer is the source of truth:
    // persist it on the scan for reporting/history, and record the override in the
    // audit trail when it differs from the dealer the OCR/stock originally implied.
    // Non-fatal — a metadata-write failure must never abort the check-in or strand
    // the scan as 'pending'.
    try {
      await updateScan(scan.id, { dealershipId: dealer.id })
      if (input.ocrDealershipId !== undefined && (input.ocrDealershipName ?? '') !== dealer.name) {
        await logScanEvent({
          scanId: scan.id, eventType: 'dealer_changed', actor: input.approvedBy ?? null,
          oldValue: { id: input.ocrDealershipId ?? null, name: input.ocrDealershipName ?? null },
          newValue: { id: dealer.id, name: dealer.name, qbCustomerId: dealer.qbCustomerId },
        })
      }
    } catch (err) {
      logger.warn(APP, 'dealer_meta_write_failed', { scanId: scan.id, error: err instanceof Error ? err.message : String(err) })
    }

    // ── 3. Pricing decision (prompt gate) ─────────────────────────────────
    const pricing = decidePricing({ stockNumber: input.stockNumber, tagColor: input.tagColor })
    const pricingOut = {
      promptRequired: pricing.promptRequired, signals: pricing.signals,
      standardRate: pricing.standardRate, newVehicleRate: pricing.newVehicleRate,
    }
    // A no-charge redo has no price to choose, so it never needs the $125/$200 prompt.
    if (!noCharge && pricing.promptRequired && (input.rate == null)) {
      await updateScan(scan.id, { pricingPromptShown: true })
      await logScanEvent({ scanId: scan.id, eventType: 'pricing_prompted', newValue: { signals: pricing.signals } })
      return { ok: false, outcome: 'pricing_prompt_required', scanId: scan.id, dealership, pricing: pricingOut }
    }
    const rate = noCharge ? 0 : (input.rate ?? STANDARD_RATE)
    // A $0 "billed" line would be a no-charge redo without its audit record — refuse it.
    if (!noCharge && !(Number.isFinite(rate) && rate > 0)) {
      return await fail('error', { dealership, error: 'Enter a price before billing this vehicle.' }, 'invalid rate')
    }

    // ── 4. Claim this stock number (atomic, across servers) ───────────────
    // From a successful claim until the scan is finalized its status is 'checking'; no other
    // check-in of the same stock can pass this point meanwhile.
    const shownStock = (input.stockNumber ?? '').trim()
    const claim = await claimScanForStockCheck({ scanId: scan.id, stockKey, clientRequestId: input.clientRequestId })
    if (claim.kind === 'already_submitted') {
      // Same clientRequestId already produced a check-in (double tap, lost response, replayed
      // approval): hand back that result. Nothing is examined, approved, billed or queued again.
      const original = claim.scan
      if (original.status !== 'approved') {
        // The earlier attempt reached its QuickBooks write and then failed or was interrupted
        // (e.g. the Work Board step). QuickBooks may already carry the charge: never bill again
        // on this request, with or without an approval.
        return await fail('error', {
          dealership,
          error: 'An earlier attempt at this check-in stopped after billing had started. Do not scan it again — check QuickBooks and the Work Board, or ask a manager.',
        }, `clientRequestId already reached QuickBooks on scan ${original.id} — nothing written`)
      }
      if (canonicalStockKey(original.stockNumber) !== stockKey) {
        return await fail('error', { dealership, error: 'This scan was already used for a different stock number. Start a new scan.' }, `clientRequestId reused (scan ${original.id})`)
      }
      await updateScan(scan.id, { status: 'duplicate_skipped', qbSyncError: `replay of scan ${original.id}` })
      await logScanEvent({ scanId: scan.id, eventType: 'duplicate_detected', note: `replay of scan ${original.id} — nothing written` })
      return await replayedResult(original, dealership)
    }
    if (claim.kind === 'busy') {
      await updateScan(scan.id, { status: 'duplicate_skipped', qbSyncError: `stock is being checked in by scan ${claim.otherScanId}` })
      await logScanEvent({ scanId: scan.id, eventType: 'duplicate_detected', note: `stock claim held by scan ${claim.otherScanId} — nothing written` })
      return {
        ok: false, outcome: 'duplicate', scanId: scan.id, dealership,
        error: `Stock ${shownStock} is being checked in on another device right now. Wait a moment, check the Work Board, then try again.`,
      }
    }
    if (claim.kind !== 'claimed') {
      return await fail('error', { dealership, error: 'Could not start this check-in. Please scan the vehicle again.' }, 'scan was not pending at claim time')
    }

    // ── 4b. All-time repeat-stock check (live, fail closed) ───────────────
    let history: StockHistory
    try {
      history = await lookupStockHistory(input.stockNumber, scan.id)
    } catch (err) {
      const safe = err instanceof StockHistoryError ? err.message : STOCK_HISTORY_UNAVAILABLE
      return await fail('error', { dealership, error: safe }, 'stock history unavailable — nothing billed')
    }
    const repeat = describeStockRepeat(input.stockNumber, history)
    if (repeat && !noCharge && !grant) {
      // No approval → nothing happens: no QuickBooks write, no Job, no queue. `force` is irrelevant.
      return await fail('duplicate', { dealership, duplicate: duplicateFromRepeat(repeat) }, 'repeat stock — manager approval required')
    }
    if (noCharge && !repeat) {
      return await fail('error', { dealership, error: 'A no-charge redo is only for a vehicle that was serviced before. Check the stock number, or bill it normally.' }, 'no-charge refused — stock has no history')
    }

    // ── 4c. VIN already on the Work Board (separate safety, checked AFTER the stock rule so it
    //        can never hide a repeat). A manager approval or a no-charge redo is an explicit
    //        decision to put the vehicle on the board again; `force` keeps its old meaning.
    let vinActiveOrderId: string | null = null
    if (input.vin && !input.force) {
      const activeOrder = await findActiveOrderByVin(input.vin)
      if (activeOrder) {
        if (!grant && !noCharge) {
          return await fail('duplicate', { dealership, duplicate: { kind: 'vin_active', reason: `VIN ${input.vin} already on the Work Board`, existingOrderId: activeOrder.id } }, 'duplicate VIN on work board')
        }
        vinActiveOrderId = activeOrder.id
      }
    }

    // ── 4d. Durable audit record BEFORE anything is billed or put on the board ─
    // (If this insert fails the check-in stops here.) Never contains a PIN.
    const approvalUsed = grant && (repeat || vinActiveOrderId) ? grant : null
    const decisionRecord = {
      stockNumber: shownStock, stockKey, rate,
      dealershipId: dealership.id, dealershipName: dealership.name, qbCustomerId: dealership.qbCustomerId,
      clientRequestId: input.clientRequestId ?? null, operator: input.approvedBy ?? null,
      priorEvidence: repeat?.evidence ?? [], vinActiveOrderId,
    }
    if (noCharge) {
      await logScanEvent({
        scanId: scan.id, eventType: 'repeat_no_charge', actor: grant?.name ?? input.approvedBy ?? null,
        note: `No-charge redo of repeat stock ${shownStock} — no QuickBooks invoice`,
        newValue: {
          decision: 'no_charge', ...decisionRecord,
          ...(grant && { approvedByKey: grant.key, approvedByName: grant.name, dealerContact: grant.dealerContact }),
        },
      })
    } else if (approvalUsed) {
      await logScanEvent({
        scanId: scan.id, eventType: 'repeat_approved', actor: approvalUsed.name,
        note: `Manager ${approvalUsed.name} approved billing stock ${shownStock} again (dealer contact: ${approvalUsed.dealerContact})`,
        newValue: {
          decision: 'bill', approvedByKey: approvalUsed.key, approvedByName: approvalUsed.name,
          dealerContact: approvalUsed.dealerContact, ...decisionRecord,
        },
      })
    }

    // ── 4e. No-charge redo: Work Board only — no QuickBooks write, nothing queued ─
    if (noCharge) {
      const vehicle = await findOrCreateVehicle({ vin: input.vin, year: input.year, make: input.make, model: input.model, color: input.color })
      const order = await createServiceOrder({
        vehicleId:   vehicle.id,
        source:      'dealer',
        serviceType: 'dealer_detail',
        checkedInBy: input.approvedBy ?? undefined,
        notes:       `Stock: ${input.stockNumber ?? 'n/a'} | Invoice: NO CHARGE (repeat redo) | ${dealership.name}`,
        customerName: dealership.name,
        services:    ['Complete Detail'],
        isUrgent:    input.urgent ?? false,
      })
      await logScanEvent({ scanId: scan.id, eventType: 'work_board_created', newValue: { serviceOrderId: order.id, orderNumber: order.orderNumber } })
      await updateScan(scan.id, {
        status:          'approved',
        approvedAt:      new Date(),
        approvedBy:      input.approvedBy ?? null,
        rate:            0,
        qbInvoiceNumber: null,
        qbSyncStatus:    'no_charge',   // never 'queued': the retry drain and attach must skip it
        qbSyncError:     null,
        serviceOrderId:  order.id,
        scanDurationMs:  input.scanDurationMs ?? null,
      })
      await logScanEvent({ scanId: scan.id, eventType: 'approved', actor: input.approvedBy ?? null, newValue: { rate: 0, invoice: 'NO CHARGE', noCharge: true } })
      logger.info(APP, 'checkin.no_charge', { scanId: scan.id, dealer: dealership.name, stockKey })
      return { ok: true, outcome: 'no_charge', scanId: scan.id, dealership, pricing: pricingOut, serviceOrderId: order.id, vehicleId: vehicle.id }
    }

    // ── 5. Resolve target invoice (LIVE) + item/terms ─────────────────────
    await logScanEvent({ scanId: scan.id, eventType: 'invoice_status_checked' })
    const itemId = await resolveDealerDetailItem()
    const termId = await resolveDueOnReceiptTermId()
    const appendable = await findAppendableInvoice(dealership.qbCustomerId)

    const line = {
      description: formatLineDescription(input),
      amount:      rate,
      serviceDate: new Date().toISOString().slice(0, 10),
    }

    // Dealer billing email: ensure the QB customer carries the CONFIGURED billing email
    // (fill only when blank, never overwrite a different one) and set it on the invoice.
    // Non-fatal + additive — pricing/numbering/item/tax/queue behavior are unchanged; when
    // no billing email is configured (e.g. Purdy), billEmail stays null and BillEmail blank.
    let dealerBillEmail: string | null = null
    try {
      const rec = await reconcileCustomerEmail(dealership.qbCustomerId, dealer.billingEmail ?? null)
      dealerBillEmail = rec.billEmail
      if (rec.conflict) await logScanEvent({ scanId: scan.id, eventType: 'email_conflict', note: `QB customer email differs from configured ${dealer.billingEmail}` })
    } catch (err) {
      logger.warn(APP, 'dealer_email_reconcile_failed', { scanId: scan.id, error: String(err) })
    }

    // ── 5b. Write intent + baseline (durable, BEFORE the write) ───────────
    // The refs of every QuickBooks line that ALREADY bills this stock. If the write below fails
    // ambiguously (timeout after QuickBooks saved it), the queue retry proves what happened by
    // comparing live lines to this baseline — an older line alone never counts as "written".
    await logScanEvent({
      scanId: scan.id, eventType: 'qb_write_intent', actor: input.approvedBy ?? null,
      newValue: {
        // `rate` here is the EXACT approved amount (cents kept); the retry bills this, not
        // dealer_scans.rate, which is an integer column and is left null for a fractional price.
        stockKey, baselineRefs: history.lines.map((l) => l.ref), rate,
        description: line.description, serviceDate: line.serviceDate,
        dealershipId: dealership.id, qbCustomerId: dealership.qbCustomerId,
        target: appendable ? { invoiceId: appendable.id, invoiceNumber: appendable.docNumber } : 'new_invoice',
        clientRequestId: input.clientRequestId ?? null,
        repeat: Boolean(repeat), repeatApproved: Boolean(repeat && approvalUsed),
      },
    })

    // ── 6. Write to QuickBooks (queue on failure — never lose the scan) ───
    const action: 'created' | 'appended' = appendable ? 'appended' : 'created'
    let invoiceResult: { invoiceId: string; invoiceNumber: string | null; lineCount: number } | null = null
    let queued = false
    let qbError: string | null = null
    const qbStart = Date.now()
    try {
      // requestId = the scan id: QuickBooks treats a repeat of the same write as the same write.
      // An append also names the confirmed customer and the SyncToken it was chosen at, so a
      // changed or wrong invoice is refused instead of appended to.
      if (appendable) {
        invoiceResult = await appendDealerLine({
          requestId: scan.id, customerId: dealership.qbCustomerId, expectedSyncToken: appendable.syncToken,
          invoiceId: appendable.id, itemId, line, billEmail: dealerBillEmail,
        })
        qbWritten = true
        await logScanEvent({ scanId: scan.id, eventType: 'qb_synced', newValue: { invoiceId: invoiceResult.invoiceId, action, lineCount: invoiceResult.lineCount } })
      } else {
        invoiceResult = await createDealerInvoice({ requestId: scan.id, customerId: dealership.qbCustomerId, itemId, salesTermId: termId, line, billEmail: dealerBillEmail })
        qbWritten = true
        await logScanEvent({ scanId: scan.id, eventType: 'invoice_created', newValue: { invoiceId: invoiceResult.invoiceId, number: invoiceResult.invoiceNumber } })
        await logScanEvent({ scanId: scan.id, eventType: 'qb_synced', newValue: { invoiceId: invoiceResult.invoiceId, action, lineCount: invoiceResult.lineCount } })
      }
    } catch (err) {
      // The line is in QuickBooks but its audit event could not be saved: not a queue case —
      // queueing would invite a second write. Fail to the outer handler (nothing more is billed).
      if (qbWritten) throw err
      // QuickBooks unavailable → queue the invoice; the vehicle still goes on the board.
      queued = true
      qbError = String(err)
      await logScanEvent({ scanId: scan.id, eventType: 'qb_queued', note: qbError })
      logger.warn(APP, 'checkin.qb_queued', { scanId: scan.id, error: qbError })
    }
    const qbLatencyMs = Date.now() - qbStart

    // ── 7. Work Board entry (always — so the vehicle appears immediately) ──
    const vehicle = await findOrCreateVehicle({ vin: input.vin, year: input.year, make: input.make, model: input.model, color: input.color })
    const invoiceLabel = queued ? 'PENDING SYNC' : (invoiceResult?.invoiceNumber ?? invoiceResult?.invoiceId ?? 'n/a')
    const order = await createServiceOrder({
      vehicleId:   vehicle.id,
      source:      'dealer',
      serviceType: 'dealer_detail',
      checkedInBy: input.approvedBy ?? undefined,
      notes:       `Stock: ${input.stockNumber ?? 'n/a'} | Invoice: ${invoiceLabel} | ${dealership.name}`
        + (approvalUsed ? ` | Repeat approved by ${approvalUsed.name}` : ''),
      customerName: dealership.name,       // Work Board card title = dealer
      services:    ['Complete Detail'],    // operational default label only (no extra QB line)
      isUrgent:    input.urgent ?? false,
    })
    await logScanEvent({ scanId: scan.id, eventType: 'work_board_created', newValue: { serviceOrderId: order.id, orderNumber: order.orderNumber } })

    // ── 8. Finalize scan ──────────────────────────────────────────────────
    await updateScan(scan.id, {
      status:          'approved',
      approvedAt:      new Date(),
      approvedBy:      input.approvedBy ?? null,
      // Integer column: a price with cents is kept exactly in the qb_write_intent /
      // repeat_approved / approved events instead of being rounded here.
      rate:            Number.isInteger(rate) ? rate : null,
      qbInvoiceNumber: invoiceResult?.invoiceNumber ?? null,
      qbSyncStatus:    queued ? 'queued' : 'synced',
      qbSyncError:     qbError,
      qbSyncedAt:      queued ? null : new Date(),
      serviceOrderId:  order.id,
      scanDurationMs:  input.scanDurationMs ?? null,
      qbLatencyMs,
    })
    await logScanEvent({ scanId: scan.id, eventType: 'approved', actor: input.approvedBy ?? null, newValue: { rate, invoice: invoiceLabel, queued } })

    logger.info(APP, 'checkin.success', { scanId: scan.id, dealer: dealership.name, action, invoice: invoiceLabel, rate, queued, qbLatencyMs })

    return {
      ok: true,
      outcome: queued ? 'queued' : (action === 'created' ? 'created_invoice' : 'appended'),
      scanId: scan.id,
      dealership,
      pricing: pricingOut,
      invoice: invoiceResult
        ? { id: invoiceResult.invoiceId, number: invoiceResult.invoiceNumber, action, lineCount: invoiceResult.lineCount, rate }
        : undefined,
      serviceOrderId: order.id,
      vehicleId: vehicle.id,
      warnings: queued ? ['QuickBooks was unavailable — invoice queued and will sync automatically.'] : undefined,
    }
  } catch (err) {
    logger.error(APP, 'checkin.error', { scanId: scan.id, qbWritten, error: String(err) })
    // The raw error stays in the scan record and the log; the phone gets a safe sentence. After a
    // QuickBooks write the same request can never bill again (the claim sees its write intent).
    return await fail('error', {
      error: qbWritten
        ? 'QuickBooks was billed, but the vehicle could not be added to the Work Board. Do not scan it again — tell a manager.'
        : 'Could not complete the check-in. Check the Work Board before trying again.',
    }, String(err))
  }
}

/**
 * The saved result of an earlier submit with the same clientRequestId, rebuilt from the scan
 * and its audit trail. Read-only — nothing is billed, queued or put on the board again.
 */
async function replayedResult(
  original: { id: string; serviceOrderId: string | null; qbInvoiceNumber: string | null; qbSyncStatus: string | null; rate: number | null },
  dealership: { id: string; name: string; qbCustomerId: string | null },
): Promise<CheckInResult> {
  const base = {
    ok: true, scanId: original.id, dealership, replayed: true,
    serviceOrderId: original.serviceOrderId ?? undefined,
    warnings: ['This check-in was already saved. Nothing was billed again.'],
  }
  if (original.qbSyncStatus === 'no_charge') return { ...base, outcome: 'no_charge' }
  if (original.qbSyncStatus !== 'synced') return { ...base, outcome: 'queued' }
  const synced = await getLatestScanEvent(original.id, 'qb_synced')
  const v = (synced?.newValue ?? {}) as { invoiceId?: unknown; action?: unknown; lineCount?: unknown }
  const action = v.action === 'created' ? 'created' : 'appended'
  const exactRate = intentOf(await getLatestScanEvent(original.id, 'qb_write_intent'))?.rate
  return {
    ...base,
    outcome: action === 'created' ? 'created_invoice' : 'appended',
    invoice: {
      id: v.invoiceId == null ? '' : String(v.invoiceId), number: original.qbInvoiceNumber, action,
      lineCount: Number(v.lineCount) || 0, rate: exactRate ?? original.rate ?? 0,
    },
  }
}

/** The durable facts recorded before a check-in's first QuickBooks write (qb_write_intent). */
interface WriteIntent {
  baselineRefs: string[]
  /** Exact approved amount, cents included. */
  rate: number | null
  stockKey: string | null
  qbCustomerId: string | null
  description: string | null
  serviceDate: string | null
}

function intentOf(event: { newValue: unknown } | null): WriteIntent | null {
  const v = event?.newValue as Record<string, unknown> | null | undefined
  if (!v || typeof v !== 'object' || !Array.isArray(v.baselineRefs)) return null
  const str = (x: unknown) => (typeof x === 'string' && x ? x : null)
  return {
    baselineRefs: v.baselineRefs.map(String),
    rate: typeof v.rate === 'number' && Number.isFinite(v.rate) && v.rate > 0 ? v.rate : null,
    stockKey: str(v.stockKey), qbCustomerId: str(v.qbCustomerId),
    description: str(v.description), serviceDate: str(v.serviceDate),
  }
}

export interface RetryResult {
  processed: number
  synced:    number
  stillQueued: number
  /** 'held' = could not prove it is safe to bill; the scan is now qb_sync_status 'needs_review'. */
  details:   Array<{ scanId: string; result: 'synced' | 'failed' | 'skipped' | 'held'; invoice?: string | null; error?: string }>
}

/** Sync statuses of another scan that may still write (or have just written) a QuickBooks line. */
const IN_FLIGHT_SYNC = ['queued', 'syncing', 'needs_review']

/**
 * Drain the queue of check-ins whose QuickBooks write failed. Safe to run repeatedly and
 * concurrently (cron + manual): each scan is claimed ('queued' → 'syncing') for one attempt.
 *
 * A retry never bills on a guess. Before writing it re-reads the stock's full live history and
 * compares it with the baseline recorded before the original write (qb_write_intent):
 *   - no new line            → the original write never landed → write it now, once;
 *   - exactly one new line   → the original write DID land → link that invoice, write nothing;
 *   - anything it can't prove, a repeat with no recorded manager approval, or a scan queued
 *     before this protection with existing history → HELD for manual review ('needs_review').
 * An older line for the same stock is never taken as proof that a queued repeat succeeded.
 * No-charge redos and hand-made (external) invoices are never touched.
 *
 * The amount billed is the EXACT approved amount from the write intent (cents kept). A retry is
 * also held when the intent no longer matches the scan (dealer's QuickBooks customer, stock
 * number or amount changed), when another visit of the stock was billed or queued since, or when
 * the one new line is not this visit's (other customer, other amount, other service date).
 *
 * `onlyScanId` (manual attach of one Job) processes just that scan — same claim, same safety, and
 * no other scan or claim is touched.
 */
export async function retryQueuedCheckIns(limit = 50, onlyScanId?: string): Promise<RetryResult> {
  let queued: DealerScanRow[]
  if (onlyScanId) {
    const one = await getScan(onlyScanId)
    queued = one && one.qbSyncStatus === 'queued' ? [one] : []
  } else {
    // Release claims whose owner crashed, so an interrupted check-in/retry cannot block forever.
    try {
      const released = await releaseStaleClaims()
      for (const id of released.checkIns) await logScanEvent({ scanId: id, eventType: 'error', note: 'check-in interrupted before it finished — claim released' })
      for (const id of released.syncs) await logScanEvent({ scanId: id, eventType: 'qb_queued', note: 'retry interrupted — returned to the queue' })
    } catch (err) {
      logger.warn(APP, 'retry.stale_release_failed', { error: String(err) })
    }
    queued = await listQueuedScans(limit)
  }
  const details: RetryResult['details'] = []
  let synced = 0

  for (const scan of queued) {
    if (scan.qbInvoiceExternal || scan.qbSyncStatus !== 'queued' || scan.status !== 'approved') {
      details.push({ scanId: scan.id, result: 'skipped', error: 'not eligible for an automatic QuickBooks write' })
      continue
    }
    let claimed = false
    try {
      const dealer = await resolveDealer({ dealershipId: scan.dealershipId, stockNumber: scan.stockNumber })
      if (!dealer?.qbCustomerId) {
        details.push({ scanId: scan.id, result: 'skipped', error: 'no dealer/QB mapping' })
        continue
      }
      claimed = await claimQueuedScanForSync(scan.id)
      if (!claimed) {
        details.push({ scanId: scan.id, result: 'skipped', error: 'already being synced or no longer queued' })
        continue
      }

      const hold = async (reason: string) => {
        await updateScan(scan.id, { qbSyncStatus: 'needs_review', qbSyncError: reason })
        await logScanEvent({ scanId: scan.id, eventType: 'retry_held', note: reason })
        logger.warn(APP, 'retry.held', { scanId: scan.id, reason })
        details.push({ scanId: scan.id, result: 'held', error: reason })
      }
      if (!canonicalStockKey(scan.stockNumber)) { await hold(STOCK_REQUIRED); continue }

      // Live history (fail closed: a read error leaves the scan queued, nothing written).
      const history = await lookupStockHistory(scan.stockNumber, scan.id)
      const intent = intentOf(await getLatestScanEvent(scan.id, 'qb_write_intent'))
      const approved = await getLatestScanEvent(scan.id, 'repeat_approved')
      const createdAt = scan.createdAt.getTime()

      // What exactly was approved to be billed. With an intent it is the recorded exact amount
      // (never a default, never a rounded column value); the intent must still describe this scan.
      const amount = intent ? intent.rate : scan.rate
      if (amount == null || !(amount > 0)) { await hold('The approved amount for this check-in is not on record. Check the price, then attach the invoice by hand.'); continue }
      if (intent) {
        if (intent.qbCustomerId !== dealer.qbCustomerId) { await hold('The dealership’s QuickBooks customer changed since this check-in was approved. Check which customer should be billed.'); continue }
        if (intent.stockKey !== canonicalStockKey(scan.stockNumber)) { await hold('The stock number changed since this check-in was approved. Check the stock history before billing.'); continue }
        if (scan.rate != null && scan.rate !== amount) { await hold('The price on this Job no longer matches the approved amount. Check the price before billing.'); continue }
      }
      const serviceDate = intent?.serviceDate ?? scan.createdAt.toISOString().slice(0, 10)

      const decision = decideQueuedRetry({
        hasIntent: Boolean(intent),
        baselineRefs: intent?.baselineRefs ?? [],
        currentRefs: history.lines.map((l) => l.ref),
        priorScanCount: history.scans.filter((o) => o.createdAt.getTime() < createdAt).length,
        competingScanCount: history.scans.filter((o) =>
          o.qbSyncStatus !== 'no_charge'
          && (o.qbSyncedAt ? o.qbSyncedAt.getTime() >= createdAt : IN_FLIGHT_SYNC.includes(o.qbSyncStatus ?? ''))).length,
        repeatApproved: Boolean(approved),
      })
      if (decision.kind === 'hold') { await hold(decision.reason); continue }

      let invoiceNumber: string | null
      if (decision.kind === 'link') {
        // The earlier attempt's line is in QuickBooks: link it, write nothing.
        // …but only when it is provably THIS visit's line: same QuickBooks customer, same
        // amount, same service date. A line for another dealer or another visit is never a receipt.
        const found = history.lines.find((l) => l.ref === decision.ref)
        if (!found || found.qbCustomerId !== dealer.qbCustomerId || found.amount !== amount || found.serviceDate !== serviceDate) {
          await hold('QuickBooks shows a new line for this stock number, but its customer, amount or service date does not match this check-in. Check QuickBooks before billing.')
          continue
        }
        invoiceNumber = found.invoiceNumber
        await updateScan(scan.id, { qbSyncStatus: 'synced', qbInvoiceNumber: invoiceNumber, qbSyncError: null, qbSyncedAt: new Date() })
        await logScanEvent({ scanId: scan.id, eventType: 'qb_synced', note: 'retry: line was already in QuickBooks — linked, not written again', newValue: { invoice: invoiceNumber, lineRef: decision.ref } })
      } else {
        const itemId = await resolveDealerDetailItem()
        const termId = await resolveDueOnReceiptTermId()
        const appendable = await findAppendableInvoice(dealer.qbCustomerId)
        const line = { description: formatLineDescription(scan), amount, serviceDate }
        // Stock history can take several requests. Recheck the claimed job in
        // case the shop removed, corrected or manually linked it in the meantime.
        const current = await getScan(scan.id)
        if (!current || current.status !== 'approved' || current.qbSyncStatus !== 'syncing' ||
            current.qbInvoiceExternal || current.qbInvoiceNumber || current.serviceOrderId !== scan.serviceOrderId ||
            current.dealershipId !== scan.dealershipId || current.rate !== scan.rate ||
            canonicalStockKey(current.stockNumber) !== history.stockKey) {
          await releaseQueuedScanSync(scan.id)
          details.push({ scanId: scan.id, result: 'skipped', error: 'The job changed during the stock check. Nothing was billed.' })
          continue
        }
        // Same requestId (the scan id) as the original attempt and every other retry of it.
        const written = appendable
          ? await appendDealerLine({ requestId: scan.id, customerId: dealer.qbCustomerId, expectedSyncToken: appendable.syncToken, invoiceId: appendable.id, itemId, line })
          : await createDealerInvoice({ requestId: scan.id, customerId: dealer.qbCustomerId, itemId, salesTermId: termId, line })
        invoiceNumber = written.invoiceNumber
        await updateScan(scan.id, { qbSyncStatus: 'synced', qbInvoiceNumber: invoiceNumber, qbSyncError: null, qbSyncedAt: new Date() })
        await logScanEvent({ scanId: scan.id, eventType: 'qb_synced', note: 'retry', newValue: { invoice: invoiceNumber } })
      }
      synced++
      details.push({ scanId: scan.id, result: 'synced', invoice: invoiceNumber })
    } catch (err) {
      // Back to 'queued'. If the write actually landed, the next run sees a line beyond the
      // baseline and links it instead of writing again.
      const message = err instanceof StockHistoryError ? err.message : String(err)
      if (claimed) await releaseQueuedScanSync(scan.id, `retry failed: ${message}`).catch(() => undefined)
      await logScanEvent({ scanId: scan.id, eventType: 'error', note: 'retry failed: ' + message }).catch(() => undefined)
      details.push({ scanId: scan.id, result: 'failed', error: message })
    }
  }

  return { processed: queued.length, synced, stillQueued: queued.length - synced, details }
}
