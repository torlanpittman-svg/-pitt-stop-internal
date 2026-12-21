/**
 * Repeat-stock detection — the ONE all-time check shared by the check-in preview, the check-in
 * confirm, the queue retry and the manual invoice attach.
 *
 * A full stock number that was serviced before needs manager approval before it is billed again:
 * at ANY dealership, of ANY age, regardless of VIN. Two live sources are read every time (there is
 * no cache, so a "clear" answer is never stale):
 *   1. approved production check-ins in dealer_scans (completed, queued, no-charge, hand-invoiced);
 *   2. every non-void QuickBooks invoice of every configured dealership customer — paid, open or
 *      sent — matched on the exact "#STOCK" token of each line description.
 *
 * Read-only. FAILS CLOSED: if either source cannot be read, StockHistoryError is thrown (its
 * message is safe to show) and the caller must not bill.
 */
import { logger } from '@/platform/logger'
import { listDealerships } from '@/apps/vehicle-entry/db'
import { queryQBO, qboEscape } from '@/apps/quickbooks/client'
import { listApprovedScansByStockKey, type DealerScanRow } from './db'
import { canonicalStockKey, descriptionMatchesStockKey, isVoidedQbInvoice } from './rules'

const APP = 'dealer-checkin:repeat'

/** QuickBooks' maximum page size for a query. */
export const QB_HISTORY_PAGE_SIZE = 1000
/** Hard stop (200k invoices per customer batch) — beyond it the history is not trusted. */
const QB_HISTORY_MAX_PAGES = 200
/** Dealership customers per IN (...) query. */
const QB_CUSTOMER_BATCH = 25
const SHOP_TIME_ZONE = 'America/Chicago'
const EVIDENCE_LIMIT = 10

export const STOCK_HISTORY_UNAVAILABLE =
  'Could not verify this stock number’s service history. Nothing was billed. Try again in a moment.'
export const STOCK_REQUIRED = 'A stock number is required before a dealer vehicle can be billed.'

/** History could not be established. `message` is always safe to show to the operator. */
export class StockHistoryError extends Error {
  /** The underlying failure — for logs only, never for display. */
  readonly cause?: unknown
  constructor(message: string = STOCK_HISTORY_UNAVAILABLE, options?: { cause?: unknown }) {
    super(message)
    this.name = 'StockHistoryError'
    if (options?.cause !== undefined) this.cause = options.cause
  }
}

/** A matching QuickBooks invoice line. `ref` (invoiceId:lineId) identifies the line itself. */
export interface StockLineEvidence {
  ref: string
  invoiceId: string
  invoiceNumber: string | null
  qbCustomerId: string | null
  customerName: string | null
  description: string
  amount: number | null
  /** Line service date, else the invoice date (YYYY-MM-DD). */
  date: string | null
  /** The line's own service date only (null when QuickBooks has none) — identifies the visit. */
  serviceDate: string | null
}

export interface StockHistory {
  stockKey: string
  /** Approved production check-ins of this stock (excluding `excludeScanId`), newest first. */
  scans: DealerScanRow[]
  /** Matching lines on non-void invoices of every dealership QuickBooks customer. */
  lines: StockLineEvidence[]
  /** dealershipId → name and QuickBooks customer id → dealership name, for readable messages. */
  dealerNames: { byId: Record<string, string>; byQbCustomerId: Record<string, string> }
}

/** One prior record, as shown to the manager and stored in the repeat_approved audit event. */
export interface RepeatEvidence {
  source: 'scan' | 'quickbooks'
  date: string | null
  dealerName: string | null
  invoiceNumber: string | null
  amount: number | null
  scanId?: string
  serviceOrderId?: string | null
  /** dealer_scans.qb_sync_status of a scan record: synced | queued | no_charge | … */
  billing?: string | null
  qbInvoiceId?: string
  qbLineRef?: string
}

export interface StockRepeat {
  /** Human-readable: stock, last service date, dealer, invoice and amount as available. */
  reason: string
  existingInvoiceNumber?: string | null
  existingOrderId?: string
  stockKey: string
  lastServiceDate: string | null
  dealerName: string | null
  amount: number | null
  /** Newest first, capped. */
  evidence: RepeatEvidence[]
}

interface RawLine {
  Id?: string
  Description?: string
  Amount?: number
  DetailType?: string
  SalesItemLineDetail?: { ServiceDate?: string }
  GroupLineDetail?: { Line?: RawLine[] }
}
interface RawInvoice {
  Id?: string
  DocNumber?: string
  TxnDate?: string
  PrivateNote?: string
  CustomerRef?: { value?: string; name?: string }
  Line?: RawLine[]
}

function matchingLines(inv: RawInvoice, stockKey: string): StockLineEvidence[] {
  const invoiceId = String(inv.Id)
  const out: StockLineEvidence[] = []
  const visit = (lines: RawLine[] | undefined, prefix: string) => {
    for (const [i, line] of (lines ?? []).entries()) {
      const lineId = `${prefix}${line.Id ?? `i${i}`}`
      if (typeof line.Description === 'string' && descriptionMatchesStockKey(line.Description, stockKey)) {
        out.push({
          ref: `${invoiceId}:${lineId}`, invoiceId, invoiceNumber: inv.DocNumber ?? null,
          qbCustomerId: inv.CustomerRef?.value ?? null, customerName: inv.CustomerRef?.name ?? null,
          description: line.Description, amount: typeof line.Amount === 'number' ? line.Amount : null,
          date: line.SalesItemLineDetail?.ServiceDate ?? inv.TxnDate ?? null,
          serviceDate: line.SalesItemLineDetail?.ServiceDate ?? null,
        })
      }
      if (line.GroupLineDetail?.Line) visit(line.GroupLineDetail.Line, `${lineId}.`)
    }
  }
  visit(inv.Line, '')
  return out
}

/**
 * Every line billing this stock across ALL dealership QuickBooks customers. One paginated query
 * per batch of customers (`CustomerRef in (...)`); line descriptions come back inside each
 * invoice, so there is never a per-invoice round trip. Any unreadable answer throws.
 */
async function readQbStockLines(stockKey: string, qbCustomerIds: string[]): Promise<StockLineEvidence[]> {
  const found: StockLineEvidence[] = []
  for (let i = 0; i < qbCustomerIds.length; i += QB_CUSTOMER_BATCH) {
    const batch = qbCustomerIds.slice(i, i + QB_CUSTOMER_BATCH)
    const quoted = batch.map((id) => `'${qboEscape(id)}'`)
    const where = quoted.length === 1 ? `CustomerRef = ${quoted[0]}` : `CustomerRef in (${quoted.join(', ')})`
    let complete = false
    for (let page = 0; page < QB_HISTORY_MAX_PAGES; page++) {
      const start = 1 + page * QB_HISTORY_PAGE_SIZE
      const res = await queryQBO<{ Invoice?: unknown }>(
        `select * from Invoice where ${where} orderby MetaData.CreateTime startposition ${start} maxresults ${QB_HISTORY_PAGE_SIZE}`,
        { requireResponse: true }, // a missing QueryResponse is not "no history"; a valid empty {} is
      )
      const invoices = res?.Invoice ?? []
      if (!Array.isArray(invoices)) throw new Error('QuickBooks returned an unreadable invoice list')
      for (const raw of invoices as RawInvoice[]) {
        if (!raw || typeof raw !== 'object' || raw.Id == null) throw new Error('QuickBooks returned an invoice without an id')
        // An invoice whose lines did not come back cannot be read as "this stock is not on it".
        if (!Array.isArray(raw.Line)) throw new Error('QuickBooks returned an invoice without its lines')
        if (isVoidedQbInvoice(raw)) continue
        found.push(...matchingLines(raw, stockKey))
      }
      if (invoices.length < QB_HISTORY_PAGE_SIZE) { complete = true; break }
    }
    if (!complete) throw new Error('QuickBooks invoice history is too large to verify')
  }
  return found
}

/**
 * Read the complete live history of a stock number. Throws StockHistoryError when the stock is
 * missing or when either source cannot be read — never returns a partial history.
 */
export async function lookupStockHistory(stock: string | null | undefined, excludeScanId?: string | null): Promise<StockHistory> {
  const stockKey = canonicalStockKey(stock)
  if (!stockKey) throw new StockHistoryError(STOCK_REQUIRED)
  try {
    const dealers = await listDealerships(false)
    const byId: Record<string, string> = {}
    const byQbCustomerId: Record<string, string> = {}
    for (const d of dealers) {
      byId[d.id] = d.name
      if (d.qbCustomerId && !(d.qbCustomerId in byQbCustomerId)) byQbCustomerId[d.qbCustomerId] = d.name
    }
    const scans = await listApprovedScansByStockKey(stockKey, excludeScanId ?? undefined)
    const lines = await readQbStockLines(stockKey, Object.keys(byQbCustomerId))
    return { stockKey, scans, lines, dealerNames: { byId, byQbCustomerId } }
  } catch (err) {
    // The raw cause (SQL text, QuickBooks response body) stays in the log, never in the message.
    logger.error(APP, 'history.lookup_failed', { stockKey, error: err instanceof Error ? err.message : String(err) })
    throw new StockHistoryError(STOCK_HISTORY_UNAVAILABLE, { cause: err })
  }
}

function shopDate(d: Date | string | null | undefined): string | null {
  if (!d) return null
  const date = d instanceof Date ? d : new Date(d)
  return Number.isNaN(date.getTime()) ? null : date.toLocaleDateString('en-CA', { timeZone: SHOP_TIME_ZONE })
}

function readableDate(iso: string | null): string | null {
  if (!iso || !/^\d{4}-\d{2}-\d{2}/.test(iso)) return null
  return new Date(`${iso.slice(0, 10)}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
}

/** Turn a history into the repeat answer (null = never serviced before). Pure. */
export function describeStockRepeat(stock: string | null | undefined, history: StockHistory): StockRepeat | null {
  const evidence: RepeatEvidence[] = [
    ...history.scans.map((s): RepeatEvidence => ({
      source: 'scan',
      date: shopDate(s.approvedAt ?? s.createdAt),
      dealerName: (s.dealershipId && history.dealerNames.byId[s.dealershipId]) || null,
      invoiceNumber: s.qbInvoiceNumber ?? null,
      amount: s.rate ?? null,
      scanId: s.id,
      serviceOrderId: s.serviceOrderId ?? null,
      billing: s.qbSyncStatus ?? null,
    })),
    ...history.lines.map((l): RepeatEvidence => ({
      source: 'quickbooks',
      date: l.date,
      dealerName: (l.qbCustomerId && history.dealerNames.byQbCustomerId[l.qbCustomerId]) || l.customerName,
      invoiceNumber: l.invoiceNumber,
      amount: l.amount,
      qbInvoiceId: l.invoiceId,
      qbLineRef: l.ref,
    })),
  ]
  if (evidence.length === 0) return null
  // Newest first; a record with an invoice number wins a tie.
  evidence.sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '') || Number(!!b.invoiceNumber) - Number(!!a.invoiceNumber))

  const last = evidence[0]
  // Only the latest visit's OWN invoice: an unbilled (queued / no-charge) visit never borrows the
  // number of an older one. The older billed visit, if any, is named separately below.
  const invoiceNumber = last.invoiceNumber
  const earlierBilled = invoiceNumber ? undefined : evidence.find((e) => e.invoiceNumber)
  const earlierWhen = readableDate(earlierBilled?.date ?? null)
  const shown = (stock ?? '').trim() || history.stockKey
  const when = readableDate(last.date)
  const billed = last.billing === 'no_charge'
    ? 'no-charge redo'
    : [
        invoiceNumber ? `invoice #${invoiceNumber}` : last.billing === 'queued' || last.billing === 'syncing' ? 'invoice still pending in QuickBooks' : null,
        last.amount != null ? `$${last.amount.toFixed(2)}` : null,
      ].filter(Boolean).join(', ')
  const reason = `Stock ${shown} was already serviced`
    + (when ? ` on ${when}` : '')
    + (last.dealerName ? ` for ${last.dealerName}` : '')
    + (billed ? ` — ${billed}` : '')
    + '.'
    + (earlierBilled ? ` An earlier visit was billed on invoice #${earlierBilled.invoiceNumber}${earlierWhen ? ` (${earlierWhen})` : ''}.` : '')
    + ' A manager must approve billing it again.'

  return {
    reason,
    existingInvoiceNumber: invoiceNumber,
    existingOrderId: evidence.find((e) => e.serviceOrderId)?.serviceOrderId ?? undefined,
    stockKey: history.stockKey,
    lastServiceDate: last.date,
    dealerName: last.dealerName,
    amount: last.amount,
    evidence: evidence.slice(0, EVIDENCE_LIMIT),
  }
}

/**
 * Has this full stock number been serviced before? Returns null when it has not, else what was
 * found. `excludeScanId` leaves out one scan (the check-in or Job being processed) from the
 * database side; QuickBooks lines are always all counted.
 *
 * Throws StockHistoryError (safe message) when the stock is missing or history cannot be read —
 * callers must treat that as "do not bill".
 */
export async function findStockRepeat(stock: string, excludeScanId?: string): Promise<StockRepeat | null> {
  return describeStockRepeat(stock, await lookupStockHistory(stock, excludeScanId))
}
