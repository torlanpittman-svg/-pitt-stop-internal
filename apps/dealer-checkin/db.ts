/**
 * Dealer check-in persistence: scan records + audit events.
 */
import { eq, and, ne, desc, sql, type SQL } from 'drizzle-orm'
export interface CheckInMetrics {
  total:            number
  approved:         number
  duplicateSkipped: number
  errors:           number
  queued:           number
  synced:           number
  pricingPrompted:  number
  today:            number
  avgScanDurationMs: number | null
  avgQbLatencyMs:    number | null
  duplicateRatePct:  number | null
}
import { getDb } from '@/platform/db'
import { dealerScans, dealerScanEvents } from './schema'
import { clampText, normalizeYear, sanitizeRawOcr, SCAN_TEXT_LIMITS as L, STOCK_KEY_STRIP_PATTERN } from './rules'

export type DealerScanRow = typeof dealerScans.$inferSelect
export type NewDealerScan = typeof dealerScans.$inferInsert

/**
 * Defense-in-depth: clamp every free-text field to its column limit before the
 * INSERT. An over-length OCR value (notably a merged year like "20268" vs
 * year varchar(4)) would otherwise throw "value too long" and lose the check-in.
 */
function clampScanFields(data: NewDealerScan): NewDealerScan {
  return {
    ...data,
    ...(data.vin !== undefined && { vin: clampText(data.vin, L.vin) }),
    ...(data.vinSource !== undefined && { vinSource: clampText(data.vinSource, L.vinSource) }),
    ...(data.stockNumber !== undefined && { stockNumber: clampText(data.stockNumber, L.stockNumber) }),
    ...(data.stockSource !== undefined && { stockSource: clampText(data.stockSource, L.stockSource) }),
    ...(data.year !== undefined && { year: normalizeYear(data.year) }),
    ...(data.make !== undefined && { make: clampText(data.make, L.make) }),
    ...(data.model !== undefined && { model: clampText(data.model, L.model) }),
    ...(data.color !== undefined && { color: clampText(data.color, L.color) }),
    ...(data.tagColor !== undefined && { tagColor: clampText(data.tagColor, L.tagColor) }),
    ...(data.approvedBy !== undefined && { approvedBy: clampText(data.approvedBy, L.approvedBy) }),
    ...(data.rawBarcode !== undefined && { rawBarcode: clampText(data.rawBarcode, L.rawBarcode) }),
    ...(data.qbLineId !== undefined && { qbLineId: clampText(data.qbLineId, L.qbLineId) }),
    ...(data.qbInvoiceNumber !== undefined && { qbInvoiceNumber: clampText(data.qbInvoiceNumber, L.qbInvoiceNumber) }),
    // Defensive backstop: strip base64/debug artifacts + NUL/control chars and
    // size-cap the OCR payload before it hits the raw_ocr jsonb column.
    ...(data.rawOcr !== undefined && { rawOcr: sanitizeRawOcr(data.rawOcr) as never }),
  }
}

export async function createScan(data: NewDealerScan): Promise<DealerScanRow> {
  const db = getDb()
  const [row] = await db.insert(dealerScans).values(clampScanFields(data)).returning()
  return row
}

export async function updateScan(id: string, data: Partial<NewDealerScan>): Promise<DealerScanRow | null> {
  const db = getDb()
  const [row] = await db
    .update(dealerScans)
    .set({ ...data, updatedAt: new Date() })
    .where(eq(dealerScans.id, id))
    .returning()
  return row ?? null
}

export async function getScan(id: string): Promise<DealerScanRow | null> {
  const db = getDb()
  const [row] = await db.select().from(dealerScans).where(eq(dealerScans.id, id)).limit(1)
  return row ?? null
}

/** The dealer scan behind a Job (Work Board order), or null for a retail Job.
 *  Newest first in the unlikely case a Job was linked more than once. */
export async function getScanByServiceOrderId(serviceOrderId: string): Promise<DealerScanRow | null> {
  const db = getDb()
  const [row] = await db.select().from(dealerScans)
    .where(eq(dealerScans.serviceOrderId, serviceOrderId))
    .orderBy(desc(dealerScans.createdAt)).limit(1)
  return row ?? null
}

/** Reuse an already-stored image URL for identical bytes (dedup by sha-256). */
export async function findImageUrlByHash(hash: string): Promise<string | null> {
  const db = getDb()
  const [row] = await db
    .select({ photoUrl: dealerScans.photoUrl })
    .from(dealerScans)
    .where(and(
      eq(dealerScans.imageHash, hash),
      sql`${dealerScans.photoUrl} is not null`,
      sql`${dealerScans.imageDeletedAt} is null`,
    ))
    .orderBy(desc(dealerScans.createdAt))
    .limit(1)
  return row?.photoUrl ?? null
}

/** True when a scan row still references this Blob URL (so it must not be deleted). */
export async function photoUrlInUse(url: string): Promise<boolean> {
  const db = getDb()
  const [row] = await db.select({ id: dealerScans.id }).from(dealerScans).where(eq(dealerScans.photoUrl, url)).limit(1)
  return Boolean(row)
}

/** Most recent scans for the admin Scan History view. */
export async function listRecentScans(limit = 50): Promise<DealerScanRow[]> {
  const db = getDb()
  return db.select().from(dealerScans).orderBy(desc(dealerScans.createdAt)).limit(limit)
}

/** Scans whose stored image is past retention (or marked reviewed) and not yet deleted. */
export async function listImagesToCleanup(retentionDays: number, limit = 200): Promise<DealerScanRow[]> {
  const db = getDb()
  const cutoff = new Date(Date.now() - retentionDays * 86400_000)
  return db
    .select()
    .from(dealerScans)
    .where(and(
      sql`${dealerScans.photoUrl} is not null`,
      sql`${dealerScans.imageDeletedAt} is null`,
      sql`(${dealerScans.imageReviewedAt} is not null or ${dealerScans.createdAt} < ${cutoff})`,
    ))
    .limit(limit)
}

export async function logScanEvent(data: {
  scanId:    string
  eventType: string
  actor?:    string | null
  oldValue?: unknown
  newValue?: unknown
  note?:     string | null
}): Promise<void> {
  const db = getDb()
  await db.insert(dealerScanEvents).values({
    scanId:    data.scanId,
    eventType: data.eventType,
    actor:     data.actor ?? null,
    oldValue:  (data.oldValue ?? null) as never,
    newValue:  (data.newValue ?? null) as never,
    note:      data.note ?? null,
  })
}

export async function listScanEvents(scanId: string) {
  const db = getDb()
  return db
    .select()
    .from(dealerScanEvents)
    .where(eq(dealerScanEvents.scanId, scanId))
    .orderBy(dealerScanEvents.createdAt)
}

/** Aggregate operational metrics over production check-ins. */
export async function getCheckInMetrics(): Promise<CheckInMetrics> {
  const db = getDb()
  const [r] = await db
    .select({
      total:            sql<number>`count(*)`,
      approved:         sql<number>`count(*) filter (where ${dealerScans.status} = 'approved')`,
      duplicateSkipped: sql<number>`count(*) filter (where ${dealerScans.status} = 'duplicate_skipped')`,
      errors:           sql<number>`count(*) filter (where ${dealerScans.status} = 'error')`,
      queued:           sql<number>`count(*) filter (where ${dealerScans.qbSyncStatus} = 'queued')`,
      synced:           sql<number>`count(*) filter (where ${dealerScans.qbSyncStatus} = 'synced')`,
      pricingPrompted:  sql<number>`count(*) filter (where ${dealerScans.pricingPromptShown} = true)`,
      today:            sql<number>`count(*) filter (where ${dealerScans.createdAt} >= date_trunc('day', now()))`,
      avgScan:          sql<number | null>`avg(${dealerScans.scanDurationMs})`,
      avgQb:            sql<number | null>`avg(${dealerScans.qbLatencyMs})`,
    })
    .from(dealerScans)
    .where(eq(dealerScans.dataType, 'production'))

  const num = (v: unknown) => (v == null ? null : Math.round(Number(v)))
  const total = Number(r.total)
  return {
    total,
    approved:         Number(r.approved),
    duplicateSkipped: Number(r.duplicateSkipped),
    errors:           Number(r.errors),
    queued:           Number(r.queued),
    synced:           Number(r.synced),
    pricingPrompted:  Number(r.pricingPrompted),
    today:            Number(r.today),
    avgScanDurationMs: num(r.avgScan),
    avgQbLatencyMs:    num(r.avgQb),
    duplicateRatePct:  total > 0 ? Math.round((Number(r.duplicateSkipped) / total) * 100) : null,
  }
}

/** Scans whose QuickBooks invoice write is queued (QB was unavailable). */
export async function listQueuedScans(limit = 50): Promise<DealerScanRow[]> {
  const db = getDb()
  return db
    .select()
    .from(dealerScans)
    .where(eq(dealerScans.qbSyncStatus, 'queued'))
    .orderBy(dealerScans.createdAt)
    .limit(limit)
}

// ── Repeat-stock history + claims ────────────────────────────────────────────
// No schema change: the claims reuse dealer_scans.status ('pending' → 'checking') and
// dealer_scans.qb_sync_status ('queued' → 'syncing'), with updated_at as the claim clock.

/**
 * How long a 'checking' / 'syncing' claim is honored. Must stay LONGER than the longest a
 * check-in or retry request can run (Vercel function limit), so a claim is only ever treated as
 * abandoned after its owner is certainly gone.
 */
export const STOCK_CLAIM_STALE_MS = 6 * 60_000

/** SQL for the canonical stock key of a column — the mirror of rules.canonicalStockKey. */
function stockKeySql(column: SQL): SQL {
  return sql`regexp_replace(upper(coalesce(${column}, '')), ${STOCK_KEY_STRIP_PATTERN}, '', 'g')`
}

const rowsOf = (r: unknown): Record<string, unknown>[] =>
  Array.isArray(r) ? (r as Record<string, unknown>[]) : ((r as { rows?: Record<string, unknown>[] })?.rows ?? [])

/** Run raw statements in ONE transaction: Neon batch in production, a real transaction elsewhere
 *  (tests). Same shape as apps/appointments/db.ts runAtomic. */
async function runAtomic(stmts: SQL[]): Promise<Record<string, unknown>[][]> {
  const db = getDb() as unknown as {
    batch?: (q: unknown[]) => Promise<unknown[]>
    execute: (s: SQL) => unknown
    transaction: <T>(fn: (tx: { execute: (s: SQL) => Promise<unknown> }) => Promise<T>) => Promise<T>
  }
  if (typeof db.batch === 'function') return (await db.batch(stmts.map((s) => db.execute(s)))).map(rowsOf)
  return db.transaction(async (tx) => {
    const out: Record<string, unknown>[][] = []
    for (const s of stmts) out.push(rowsOf(await tx.execute(s)))
    return out
  })
}

/**
 * Every APPROVED production check-in of this stock number, at any dealership and of any age
 * (completed, still queued, no-charge and hand-invoiced ones included), newest first. Removed
 * Jobs (status 'removed'), duplicates and errors are not billing history and are skipped.
 * `stockKey` must be canonical (rules.canonicalStockKey).
 */
export async function listApprovedScansByStockKey(stockKey: string, excludeScanId?: string | null): Promise<DealerScanRow[]> {
  if (!stockKey) return []
  const db = getDb()
  return db
    .select()
    .from(dealerScans)
    .where(and(
      sql`${stockKeySql(sql`${dealerScans.stockNumber}`)} = ${stockKey}`,
      eq(dealerScans.status, 'approved'),
      eq(dealerScans.dataType, 'production'),
      excludeScanId ? ne(dealerScans.id, excludeScanId) : undefined,
    ))
    .orderBy(desc(dealerScans.createdAt))
}

export type StockCheckClaim =
  | { kind: 'claimed' }
  /** Another device is checking in the same stock right now. */
  | { kind: 'busy'; otherScanId: string }
  /**
   * The same clientRequestId was already used by a check-in that is approved (double tap / lost
   * response) OR that got as far as its QuickBooks write intent and then failed or was interrupted
   * (`status` is then not 'approved'). Either way this request must never bill.
   */
  | { kind: 'already_submitted'; scan: { id: string; status: string; stockNumber: string | null; serviceOrderId: string | null; qbInvoiceNumber: string | null; qbSyncStatus: string | null; rate: number | null } }
  | { kind: 'not_pending' }

/**
 * Atomically claim a PENDING scan as the one check-in allowed to examine and bill this stock
 * number right now ('pending' → 'checking'). One transaction, serialized per stock across all
 * servers by pg_advisory_xact_lock, so two devices — or a replayed manager approval — can never
 * both pass the history check and both bill. Refused when another scan holds a live claim on the
 * same stock, or when the same clientRequestId already succeeded. The caller MUST move the scan
 * out of 'checking' on every exit (approved / duplicate_skipped / error); a crashed owner is
 * ignored after STOCK_CLAIM_STALE_MS and swept by releaseStaleClaims.
 */
export async function claimScanForStockCheck(params: {
  scanId: string
  stockKey: string
  clientRequestId?: string | null
  staleMs?: number
}): Promise<StockCheckClaim> {
  const staleSecs = Math.max(1, Math.round((params.staleMs ?? STOCK_CLAIM_STALE_MS) / 1000))
  const rid = (params.clientRequestId ?? '').trim()
  const active = sql`
    SELECT o.id FROM dealer_scans o
     WHERE o.id <> ${params.scanId}::uuid AND o.status = 'checking'
       AND o.updated_at > now() - (${staleSecs}::int * interval '1 second')
       AND ${stockKeySql(sql`o.stock_number`)} = ${params.stockKey}`
  const replayFrom = sql`
      FROM dealer_scan_events e JOIN dealer_scans s ON s.id = e.scan_id
     WHERE e.event_type = 'scanned' AND ${rid} <> '' AND e.new_value->>'clientRequestId' = ${rid}
       AND s.id <> ${params.scanId}::uuid
       AND (s.status = 'approved' OR EXISTS (
             SELECT 1 FROM dealer_scan_events w WHERE w.scan_id = s.id AND w.event_type = 'qb_write_intent'))`
  const [, claimed, busy, replay] = await runAtomic([
    sql`SELECT pg_advisory_xact_lock(hashtext(${`dealer-stock:${params.stockKey}`}))`,
    sql`UPDATE dealer_scans SET status = 'checking', updated_at = now()
         WHERE id = ${params.scanId}::uuid AND status = 'pending'
           AND NOT EXISTS (${active})
           AND NOT EXISTS (SELECT 1 ${replayFrom})
         RETURNING id`,
    sql`${active} LIMIT 1`,
    sql`SELECT s.id, s.status, s.stock_number, s.service_order_id, s.qb_invoice_number, s.qb_sync_status, s.rate ${replayFrom}
         ORDER BY (s.status = 'approved') DESC, s.created_at DESC LIMIT 1`,
  ])
  if (claimed.length > 0) return { kind: 'claimed' }
  const r = replay[0]
  // A same-request check-in still in flight on another device reads as "busy", not "interrupted".
  if (r && (r.status === 'approved' || !busy[0])) {
    return {
      kind: 'already_submitted',
      scan: {
        id: String(r.id), status: String(r.status), stockNumber: (r.stock_number as string | null) ?? null,
        serviceOrderId: (r.service_order_id as string | null) ?? null,
        qbInvoiceNumber: (r.qb_invoice_number as string | null) ?? null,
        qbSyncStatus: (r.qb_sync_status as string | null) ?? null,
        rate: r.rate == null ? null : Number(r.rate),
      },
    }
  }
  if (busy[0]) return { kind: 'busy', otherScanId: String(busy[0].id) }
  return { kind: 'not_pending' }
}

/**
 * Claim a QUEUED check-in for one QuickBooks write attempt ('queued' → 'syncing'), so two drains
 * (cron + manual retry, or a manual attach) never write the same scan together. Only an approved,
 * app-invoiced scan can be claimed — never a removed Job, a no-charge redo or a hand-made invoice.
 */
export async function claimQueuedScanForSync(scanId: string): Promise<boolean> {
  const db = getDb()
  const rows = await db
    .update(dealerScans)
    .set({ qbSyncStatus: 'syncing', updatedAt: new Date() })
    .where(and(
      eq(dealerScans.id, scanId),
      eq(dealerScans.qbSyncStatus, 'queued'),
      eq(dealerScans.status, 'approved'),
      eq(dealerScans.qbInvoiceExternal, false),
    ))
    .returning({ id: dealerScans.id })
  return rows.length > 0
}

/**
 * Give a 'syncing' claim back after a failed attempt: 'queued' again for a live Job, 'removed'
 * if the Job was removed from the Work Board meanwhile (so it can never re-batch).
 */
export async function releaseQueuedScanSync(scanId: string, error?: string | null): Promise<void> {
  const db = getDb()
  await db.execute(sql`
    UPDATE dealer_scans
       SET qb_sync_status = CASE WHEN status = 'approved' THEN 'queued' ELSE 'removed' END,
           qb_sync_error = coalesce(${error ?? null}, qb_sync_error), updated_at = now()
     WHERE id = ${scanId}::uuid AND qb_sync_status = 'syncing'`)
}

/**
 * Release claims whose owner died (crash / timeout) more than `staleMs` ago:
 *  - 'checking' check-ins → 'error' (nothing was confirmed; if QuickBooks was already written, the
 *    next check-in of that stock finds the line and asks for manager approval),
 *  - 'syncing' retries    → back to 'queued' (the retry's baseline proof makes a re-run safe).
 * Returns the affected scan ids so the caller can write the audit events.
 */
export async function releaseStaleClaims(staleMs = STOCK_CLAIM_STALE_MS): Promise<{ checkIns: string[]; syncs: string[] }> {
  const db = getDb()
  const staleSecs = Math.max(1, Math.round(staleMs / 1000))
  const old = sql`updated_at < now() - (${staleSecs}::int * interval '1 second')`
  const checkIns = rowsOf(await db.execute(sql`
    UPDATE dealer_scans
       SET status = 'error', updated_at = now(),
           qb_sync_error = 'Check-in was interrupted before it finished. Check the Work Board and QuickBooks before scanning this vehicle again.'
     WHERE status = 'checking' AND ${old} RETURNING id`))
  const syncs = rowsOf(await db.execute(sql`
    UPDATE dealer_scans
       SET qb_sync_status = CASE WHEN status = 'approved' THEN 'queued' ELSE 'removed' END, updated_at = now()
     WHERE qb_sync_status = 'syncing' AND ${old} RETURNING id`))
  return { checkIns: checkIns.map((r) => String(r.id)), syncs: syncs.map((r) => String(r.id)) }
}

/** The newest audit event of one type for a scan (e.g. 'repeat_approved', 'qb_write_intent'). */
export async function getLatestScanEvent(scanId: string, eventType: string) {
  const db = getDb()
  const [row] = await db
    .select()
    .from(dealerScanEvents)
    .where(and(eq(dealerScanEvents.scanId, scanId), eq(dealerScanEvents.eventType, eventType)))
    .orderBy(desc(dealerScanEvents.createdAt))
    .limit(1)
  return row ?? null
}

/** Delete a scan and its events (used to clean up test check-ins). */
export async function deleteScanCascade(scanId: string): Promise<void> {
  const db = getDb()
  await db.delete(dealerScanEvents).where(eq(dealerScanEvents.scanId, scanId))
  await db.delete(dealerScans).where(eq(dealerScans.id, scanId))
}

/**
 * QuickBooks invoice numbers that were created BY HAND in QuickBooks and linked to Jobs as an
 * explicit exception (dealer_scans.qb_invoice_external). The dealer check-in / attach / retry
 * paths must never append new vehicle lines to these — see findAppendableInvoice.
 */
export async function listExternalInvoiceNumbers(): Promise<string[]> {
  const db = getDb()
  const rows = await db
    .selectDistinct({ n: dealerScans.qbInvoiceNumber })
    .from(dealerScans)
    .where(and(eq(dealerScans.qbInvoiceExternal, true), sql`${dealerScans.qbInvoiceNumber} is not null`))
  return rows.map((r) => r.n).filter((n): n is string => !!n)
}
