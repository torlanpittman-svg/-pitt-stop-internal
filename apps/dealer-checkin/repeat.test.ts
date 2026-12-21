/**
 * Repeat-stock detection: the pure matching rules and findStockRepeat's all-time lookup
 * (approved scans + every dealership's QuickBooks invoices). QuickBooks and the database are mocked;
 * nothing here touches a real system.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ scans: vi.fn(), dealers: vi.fn(), query: vi.fn() }))
vi.mock('./db', () => ({ listApprovedScansByStockKey: h.scans }))
vi.mock('@/apps/vehicle-entry/db', () => ({ listDealerships: h.dealers }))
vi.mock('@/apps/quickbooks/client', () => ({ queryQBO: h.query, qboEscape: (s: string) => s.replace(/'/g, "\\'") }))
vi.mock('@/platform/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { canonicalStockKey, descriptionMatchesStockKey, isVoidedQbInvoice, decideQueuedRetry } from './rules'
import { findStockRepeat, lookupStockHistory, StockHistoryError, QB_HISTORY_PAGE_SIZE } from './repeat'

const kia = { id: 'd-kia', name: 'Sterling Kia', stockPrefix: 'K', qbCustomerId: '11', active: true }
const bmw = { id: 'd-bmw', name: 'BMW of College Station', stockPrefix: null, qbCustomerId: '22', active: false }
const unmapped = { id: 'd-none', name: 'No QB', stockPrefix: 'Z', qbCustomerId: null, active: true }

function invoice(over: Record<string, unknown> = {}, lines: Array<Record<string, unknown>> = []) {
  return {
    Id: '900', DocNumber: '100950', TxnDate: '2026-11-02', TotalAmt: 200, Balance: 0,
    CustomerRef: { value: '11', name: 'Sterling Kia' },
    Line: lines.length ? lines : [{ Id: '1', DetailType: 'SalesItemLineDetail', Description: '2021 Kia Soul Gray #K518991', Amount: 200 }],
    ...over,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  h.scans.mockResolvedValue([])
  h.dealers.mockResolvedValue([kia, bmw, unmapped])
  h.query.mockResolvedValue({})
})

describe('canonicalStockKey', () => {
  it('ignores case, #, whitespace and separator hyphens', () => {
    for (const raw of ['k518991', ' #K518991 ', 'K-518991', 'k 518 991', 'K\u2013518991', '# k-518-991']) {
      expect(canonicalStockKey(raw)).toBe('K518991')
    }
  })
  it('keeps leading zeros and suffixes (they are different vehicles)', () => {
    expect(canonicalStockKey('00152')).toBe('00152')
    expect(canonicalStockKey('152')).not.toBe(canonicalStockKey('00152'))
    expect(canonicalStockKey('S123A')).toBe('S123A')
    expect(canonicalStockKey('S123-A')).toBe('S123A')
  })
  it('is empty for a missing or punctuation-only stock', () => {
    for (const raw of [null, undefined, '', '   ', '#', ' - ']) expect(canonicalStockKey(raw)).toBe('')
  })
})

describe('descriptionMatchesStockKey', () => {
  it('matches the exact #token regardless of case or separators', () => {
    expect(descriptionMatchesStockKey('2021 Kia Soul Gray #K518991', 'K518991')).toBe(true)
    expect(descriptionMatchesStockKey('2021 kia soul gray #k518991 redo', 'K518991')).toBe(true)
    expect(descriptionMatchesStockKey('Example Coupe #AB-00152', 'AB00152')).toBe(true)
    expect(descriptionMatchesStockKey('Example Coupe # AB 00152', 'AB00152')).toBe(true)
  })
  it('never matches a longer or shorter stock: #S123 is not #S123A, #S1234 or #S12', () => {
    expect(descriptionMatchesStockKey('Car #S123A', 'S123')).toBe(false)
    expect(descriptionMatchesStockKey('Car #S123-A', 'S123')).toBe(false)
    expect(descriptionMatchesStockKey('Car #S1234', 'S123')).toBe(false)
    expect(descriptionMatchesStockKey('Car #S12', 'S123')).toBe(false)
    expect(descriptionMatchesStockKey('Car #S123', 'S123A')).toBe(false)
    expect(descriptionMatchesStockKey('Car #00152', '152')).toBe(false)
  })
  it('accepts a bare stock at the end only when the line has no # token', () => {
    expect(descriptionMatchesStockKey('2020 Subaru Outback K129792', 'K129792')).toBe(true)
    expect(descriptionMatchesStockKey('2020 Subaru Outback k-129792', 'K129792')).toBe(true)
    expect(descriptionMatchesStockKey('K129792 2020 Subaru Outback', 'K129792')).toBe(false)   // not at the end
    expect(descriptionMatchesStockKey('2020 Subaru #K555 K129792', 'K129792')).toBe(false)     // another stock is tagged
    expect(descriptionMatchesStockKey('2020 Subaru Outback Blue', 'BLUE')).toBe(false)         // no digit → not a stock
  })
  it('is false for an empty key or description', () => {
    expect(descriptionMatchesStockKey('Car #S123', '')).toBe(false)
    expect(descriptionMatchesStockKey('', 'S123')).toBe(false)
  })
})

describe('isVoidedQbInvoice', () => {
  it('trusts only QuickBooks’ own void marker', () => {
    expect(isVoidedQbInvoice({ PrivateNote: 'Voided' })).toBe(true)
    expect(isVoidedQbInvoice({ PrivateNote: ' voided - duplicate' })).toBe(true)
    const zeroed: { PrivateNote?: string; TotalAmt: number; Balance: number } = { TotalAmt: 0, Balance: 0 }
    expect(isVoidedQbInvoice({ ...zeroed, PrivateNote: 'not voided' })).toBe(false)
    expect(isVoidedQbInvoice(zeroed)).toBe(false) // a $0 invoice is still service history
  })
})

describe('findStockRepeat', () => {
  it('returns null when neither a scan nor any dealership invoice carries the stock', async () => {
    h.query.mockResolvedValue({ Invoice: [invoice({}, [{ Id: '1', Description: 'Car #K518991A', Amount: 200 }])] })
    expect(await findStockRepeat('K518991')).toBeNull()
  })

  it('reads every mapped dealership (inactive too) in one batched IN query, not one call per invoice', async () => {
    await findStockRepeat('K518991')
    expect(h.query).toHaveBeenCalledTimes(1)
    const q = String(h.query.mock.calls[0][0])
    expect(q).toMatch(/from Invoice/i)
    expect(q).toMatch(/CustomerRef in \('11', '22'\)/i)
    expect(q).toMatch(/startposition 1 maxresults 1000/i)
    // A missing QueryResponse must stop the check, not read as "no invoices".
    expect(h.query.mock.calls[0][1]).toEqual({ requireResponse: true })
  })

  it('a valid empty answer is a clean history; an invoice that came back without its lines is not', async () => {
    h.query.mockResolvedValue({})
    expect(await findStockRepeat('K518991')).toBeNull()
    const noLines: Record<string, unknown> = { ...invoice() }
    delete noLines.Line
    h.query.mockResolvedValue({ Invoice: [noLines] })
    await expect(findStockRepeat('K518991')).rejects.toBeInstanceOf(StockHistoryError)
  })

  it('never puts an older invoice number on the latest visit when that visit is still unbilled', async () => {
    const scan = (over: Record<string, unknown>) => ({
      id: 'scan-new', serviceOrderId: 'order-new', dealershipId: 'd-kia', stockNumber: 'K518991', rate: 175,
      qbInvoiceNumber: null, qbSyncStatus: 'queued', qbSyncedAt: null, qbInvoiceExternal: false,
      approvedAt: new Date('2026-12-01T18:00:00Z'), createdAt: new Date('2026-12-01T18:00:00Z'), ...over,
    })
    h.scans.mockResolvedValue([scan({}), scan({
      id: 'scan-old', serviceOrderId: 'order-old', qbInvoiceNumber: '100801', qbSyncStatus: 'synced', rate: 200,
      approvedAt: new Date('2025-01-10T18:00:00Z'), createdAt: new Date('2025-01-10T18:00:00Z'),
    })])
    const repeat = await findStockRepeat('K518991')
    expect(repeat).toMatchObject({ existingInvoiceNumber: null, lastServiceDate: '2026-12-01', amount: 175, existingOrderId: 'order-new' })
    expect(repeat!.reason).toMatch(/Dec 1, 2026 for Sterling Kia — invoice still pending in QuickBooks, \$175\.00\./)
    expect(repeat!.reason).toMatch(/earlier visit was billed on invoice #100801 \(Jan 10, 2025\)/)
  })

  it('pages until a short page so an old invoice on a later page is still found', async () => {
    const filler = Array.from({ length: QB_HISTORY_PAGE_SIZE }, (_, i) => invoice({ Id: `f${i}`, DocNumber: `F${i}` }, [{ Id: '1', Description: 'Other #X1', Amount: 1 }]))
    h.query.mockResolvedValueOnce({ Invoice: filler }).mockResolvedValueOnce({ Invoice: [invoice()] })
    const repeat = await findStockRepeat('K518991')
    expect(h.query).toHaveBeenCalledTimes(2)
    expect(String(h.query.mock.calls[1][0])).toMatch(new RegExp(`startposition ${QB_HISTORY_PAGE_SIZE + 1} `, 'i'))
    expect(repeat?.existingInvoiceNumber).toBe('100950')
  })

  it('finds a fully paid, sent invoice at another dealership and says where, when and how much', async () => {
    h.query.mockResolvedValue({ Invoice: [invoice({ EmailStatus: 'EmailSent', CustomerRef: { value: '22', name: 'BMW QB Name' } },
      [{ Id: '7', DetailType: 'SalesItemLineDetail', Description: '2021 BMW X3 #k-518991', Amount: 175, SalesItemLineDetail: { ServiceDate: '2026-11-04' } }])] })
    const repeat = await findStockRepeat(' k518991 ')
    expect(repeat).not.toBeNull()
    expect(repeat!.stockKey).toBe('K518991')
    expect(repeat!.existingInvoiceNumber).toBe('100950')
    expect(repeat!.lastServiceDate).toBe('2026-11-04')
    expect(repeat!.dealerName).toBe('BMW of College Station')
    expect(repeat!.amount).toBe(175)
    for (const part of ['k518991', 'Nov 4, 2026', 'BMW of College Station', '100950', '$175.00']) expect(repeat!.reason).toContain(part)
    expect(repeat!.evidence[0]).toMatchObject({ source: 'quickbooks', qbInvoiceId: '900', qbLineRef: '900:7' })
  })

  it('skips a voided invoice', async () => {
    h.query.mockResolvedValue({ Invoice: [invoice({ PrivateNote: 'Voided', TotalAmt: 0, Balance: 0 })] })
    expect(await findStockRepeat('K518991')).toBeNull()
  })

  it('reports an approved scan (any age, any dealership), newest evidence first', async () => {
    h.scans.mockResolvedValue([{
      id: 'scan-1', serviceOrderId: 'order-1', dealershipId: 'd-bmw', stockNumber: 'k-518991', rate: 200,
      qbInvoiceNumber: '100801', qbSyncStatus: 'synced', qbSyncedAt: new Date('2025-01-10T18:00:00Z'),
      approvedAt: new Date('2025-01-10T18:00:00Z'), createdAt: new Date('2025-01-10T18:00:00Z'), qbInvoiceExternal: false,
    }])
    const repeat = await findStockRepeat('K518991', 'scan-self')
    expect(h.scans).toHaveBeenCalledWith('K518991', 'scan-self')
    expect(repeat).toMatchObject({ existingInvoiceNumber: '100801', existingOrderId: 'order-1', dealerName: 'BMW of College Station', amount: 200, lastServiceDate: '2025-01-10' })
    expect(repeat!.reason).toContain('100801')
    expect(repeat!.evidence[0]).toMatchObject({ source: 'scan', scanId: 'scan-1' })
  })

  it('never caches a clear result: every call reads live history again', async () => {
    expect(await findStockRepeat('K518991')).toBeNull()
    h.query.mockResolvedValue({ Invoice: [invoice()] })
    expect(await findStockRepeat('K518991')).not.toBeNull()
  })

  it('fails closed with a safe message when QuickBooks or the database cannot be read', async () => {
    h.query.mockRejectedValue(new Error('QuickBooks API /query failed (500): secret-ish body'))
    const err = await findStockRepeat('K518991').catch((e) => e)
    expect(err).toBeInstanceOf(StockHistoryError)
    expect(String(err.message)).not.toContain('secret-ish')

    h.query.mockResolvedValue({})
    h.scans.mockRejectedValue(new Error('Failed query: select ... params: ...'))
    await expect(findStockRepeat('K518991')).rejects.toBeInstanceOf(StockHistoryError)
  })

  it('fails closed on a malformed QuickBooks answer instead of reading it as "no history"', async () => {
    h.query.mockResolvedValue({ Invoice: 'nope' })
    await expect(findStockRepeat('K518991')).rejects.toBeInstanceOf(StockHistoryError)
  })

  it('refuses a missing stock number', async () => {
    await expect(findStockRepeat('  # ')).rejects.toBeInstanceOf(StockHistoryError)
    expect(h.query).not.toHaveBeenCalled()
  })

  it('lookupStockHistory exposes the matching line refs used as the retry baseline', async () => {
    h.query.mockResolvedValue({ Invoice: [invoice({}, [
      { Id: '1', Description: 'Car #K518991', Amount: 200 },
      { Id: '2', Description: 'Other #K518992', Amount: 200 },
      { Id: '3', Description: 'Car again #K518991', Amount: 200 },
    ])] })
    const history = await lookupStockHistory('K518991')
    expect(history.lines.map((l) => l.ref)).toEqual(['900:1', '900:3'])
  })
})

describe('decideQueuedRetry', () => {
  const base = { hasIntent: true, baselineRefs: [] as string[], currentRefs: [] as string[], priorScanCount: 0, competingScanCount: 0, repeatApproved: false }
  it('writes when QuickBooks shows no line beyond the baseline', () => {
    expect(decideQueuedRetry(base)).toEqual({ kind: 'write' })
    expect(decideQueuedRetry({ ...base, baselineRefs: ['9:1'], currentRefs: ['9:1'], repeatApproved: true })).toEqual({ kind: 'write' })
  })
  it('links instead of writing when exactly one new line appeared and nothing else could have written it', () => {
    expect(decideQueuedRetry({ ...base, currentRefs: ['9:4'] })).toEqual({ kind: 'link', ref: '9:4' })
    expect(decideQueuedRetry({ ...base, baselineRefs: ['9:1'], currentRefs: ['9:1', '12:2'], repeatApproved: true })).toEqual({ kind: 'link', ref: '12:2' })
  })
  it('a prior line alone never proves a queued repeat was written', () => {
    const d = decideQueuedRetry({ ...base, baselineRefs: ['9:1'], currentRefs: ['9:1'], repeatApproved: true })
    expect(d.kind).toBe('write')
  })
  it('holds for manual review when it cannot prove what happened', () => {
    expect(decideQueuedRetry({ ...base, currentRefs: ['9:4', '9:5'] }).kind).toBe('hold')
    expect(decideQueuedRetry({ ...base, currentRefs: ['9:4'], competingScanCount: 1 }).kind).toBe('hold')
  })
  it('holds when another visit of the stock was billed or queued since, even with no new line', () => {
    expect(decideQueuedRetry({ ...base, competingScanCount: 1 }).kind).toBe('hold')
    expect(decideQueuedRetry({ ...base, baselineRefs: ['9:1'], currentRefs: ['9:1'], repeatApproved: true, competingScanCount: 1 }).kind).toBe('hold')
  })
  it('never bills a repeat that has no recorded manager approval', () => {
    expect(decideQueuedRetry({ ...base, baselineRefs: ['9:1'], currentRefs: ['9:1'] }).kind).toBe('hold')
    expect(decideQueuedRetry({ ...base, priorScanCount: 1 }).kind).toBe('hold')
  })
  it('a scan queued before this protection is written only with a completely clean history', () => {
    const legacy = { ...base, hasIntent: false }
    expect(decideQueuedRetry(legacy)).toEqual({ kind: 'write' })
    expect(decideQueuedRetry({ ...legacy, currentRefs: ['9:1'] }).kind).toBe('hold')
    expect(decideQueuedRetry({ ...legacy, priorScanCount: 1, repeatApproved: true }).kind).toBe('hold')
    expect(decideQueuedRetry({ ...legacy, competingScanCount: 1 }).kind).toBe('hold')
  })
})
