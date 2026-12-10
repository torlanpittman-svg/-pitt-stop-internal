/**
 * Vehicle-correction rules — pure, no I/O. Decides how a Job's vehicle edit maps to
 * the QuickBooks dealer invoice line, so a wrong OCR read (e.g. GMC 1300 → GMC 1500)
 * can be fixed on the Work Board without recreating the Job. Orchestration + writes
 * live in the API route; these functions are trivially unit-testable.
 */
import { formatLineDescription } from './rules'

export interface VehicleFields {
  year?: string | null
  make?: string | null
  model?: string | null
  vin?: string | null
  stockNumber?: string | null
}

/** The QB line description ("YEAR MAKE MODEL COLOR #STOCK") for a set of vehicle fields + color. */
export function correctedLineDescription(f: VehicleFields, color: string | null | undefined): string {
  return formatLineDescription({ year: f.year, make: f.make, model: f.model, color: color ?? null, stockNumber: f.stockNumber })
}

/** Human-readable field diff for the audit trail (only fields that actually changed). */
export function diffVehicle(oldF: VehicleFields, newF: VehicleFields): { changed: string[]; old: VehicleFields; new: VehicleFields } {
  const keys: (keyof VehicleFields)[] = ['year', 'make', 'model', 'vin', 'stockNumber']
  const norm = (v: unknown) => (v == null ? '' : String(v).trim())
  const changed = keys.filter((k) => norm(oldF[k]) !== norm(newF[k]))
  const pick = (src: VehicleFields): VehicleFields => Object.fromEntries(changed.map((k) => [k, src[k] ?? null])) as VehicleFields
  return { changed, old: pick(oldF), new: pick(newF) }
}

/**
 * A dealer Job's notes carry the stock as "Stock: <X> | Invoice: … | <Dealer>" — the Work Board
 * card and the attach flows read it from there. Rewrite ONLY that segment's value so a corrected
 * stock shows everywhere; every other segment is kept byte-for-byte. Notes without a "Stock:"
 * segment are returned unchanged (never invent one).
 */
export function replaceStockInNotes(notes: string | null | undefined, newStock: string | null | undefined): string | null {
  if (notes == null) return null
  const stock = (newStock ?? '').trim() || 'n/a'
  return notes.replace(/(Stock:\s*)[^|]*?(\s*(?:\||$))/i, (_m, head: string, tail: string) => `${head}${stock}${tail}`)
}

/** The "#STOCK" token that identifies a dealer line on its invoice (null when there is no stock). */
export function stockLineToken(stockNumber: string | null | undefined): string | null {
  const s = (stockNumber ?? '').trim()
  return s ? `#${s}` : null
}

/**
 * Resolve a color edit. `submitted` is the form's color (undefined = the client did not send
 * one → leave color alone). The color on file is the scan's for a dealer Job (it is what the
 * invoice line was written with), else the vehicle's. Blank clears it.
 */
export function resolveColorEdit(params: {
  submitted: unknown
  scanColor?: string | null
  vehicleColor?: string | null
}): { oldColor: string | null; newColor: string | null; changed: boolean } {
  const norm = (v: unknown): string | null => { const s = (v == null ? '' : String(v)).trim(); return s || null }
  const oldColor = norm(params.scanColor) ?? norm(params.vehicleColor)
  if (params.submitted === undefined) return { oldColor, newColor: oldColor, changed: false }
  const newColor = norm(params.submitted)
  return { oldColor, newColor, changed: newColor !== oldColor }
}

export type QbSyncAction = 'update' | 'not_linked' | 'no_change'

/**
 * Decide whether a correction should touch QuickBooks.
 *  - not_linked : no synced dealer invoice line to update (retail Job, queued/unwritten,
 *                 no invoice number, no way to identify the line, or an invoice created by
 *                 hand in QuickBooks — qb_invoice_external) → update Pitt Stop only.
 *                 The line is identified by qb_line_id when stored; dealer check-in does not
 *                 store one, so the OLD "#STOCK" token is the identifier otherwise (the writer
 *                 requires it to match exactly one line).
 *  - no_change  : the QB line description is unchanged (e.g. only VIN edited) → skip QB.
 *  - update     : a synced line exists and its description changed → update that line.
 */
export function qbSyncDecision(params: {
  qbLineId: string | null | undefined
  qbInvoiceNumber: string | null | undefined
  qbSyncStatus: string | null | undefined
  /** dealer_scans.qb_invoice_external — a hand-made QB invoice is never rewritten. */
  qbInvoiceExternal?: boolean | null
  /** The stock BEFORE the edit — identifies the line when no qb_line_id is stored. */
  oldStockNumber?: string | null
  oldDescription: string
  newDescription: string
}): QbSyncAction {
  if (params.qbInvoiceExternal) return 'not_linked'
  const lineIdentifiable = !!params.qbLineId || !!stockLineToken(params.oldStockNumber)
  const linked = lineIdentifiable && !!params.qbInvoiceNumber && params.qbSyncStatus === 'synced'
  if (!linked) return 'not_linked'
  if (params.oldDescription.trim() === params.newDescription.trim()) return 'no_change'
  return 'update'
}
