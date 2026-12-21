import { describe, it, expect } from 'vitest'
import {
  canLinkInvoice,
  parseStockFromNotes,
  resolveDealerForOrder,
  findStockLineInvoice,
  mapInvoiceStatus,
  decideAttachAction,
} from './attach-rules'

const DEALERS = [
  { stockPrefix: 'U',  name: 'Sterling Subaru' },
  { stockPrefix: 'K',  name: 'Sterling Kia' },
  { stockPrefix: 'S',  name: 'Sterling Auto Group' },
  { stockPrefix: 'AP', name: 'Purdy Mazda' },
  { stockPrefix: null, name: 'BMW of College Station' },
]

describe('canLinkInvoice (environment guard)', () => {
  it('blocks sandbox QB from linking to a production job', () => {
    const r = canLinkInvoice('sandbox')
    expect(r.ok).toBe(false)
    expect(r.reason).toMatch(/sandbox/i)
  })
  it('allows production', () => {
    expect(canLinkInvoice('production').ok).toBe(true)
  })
  it('allows sandbox only with the explicit test override', () => {
    expect(canLinkInvoice('sandbox', true).ok).toBe(true)
  })
})

describe('parseStockFromNotes (manual / board entry)', () => {
  it('reads the stock token the board/check-in flow writes', () => {
    expect(parseStockFromNotes('Stock: U685978 | Sterling Subaru | Manual board-only entry (no invoice)')).toBe('U685978')
  })
  it('handles the normal check-in note format', () => {
    expect(parseStockFromNotes('Stock: K1234 | Invoice: 1077 | Sterling Kia')).toBe('K1234')
  })
  it('reads the full stock even when a tag was entered with spaces', () => {
    expect(parseStockFromNotes('Stock: AB 00123 | Dealer')).toBe('AB 00123')
    expect(parseStockFromNotes('Stock: #AB00123 | Dealer')).toBe('AB00123')
  })
  it('returns null when absent or a placeholder', () => {
    expect(parseStockFromNotes('Quick Entry · Parri Clayton · Mini Detail')).toBeNull()
    expect(parseStockFromNotes('Stock: n/a | Sterling Subaru')).toBeNull()
    expect(parseStockFromNotes(null)).toBeNull()
    expect(parseStockFromNotes('')).toBeNull()
  })
})

describe('resolveDealerForOrder', () => {
  it('resolves by stock prefix (same as normal intake)', () => {
    expect(resolveDealerForOrder({ stock: 'U685978', customerName: null }, DEALERS)?.name).toBe('Sterling Subaru')
  })
  it('prefers the longest prefix match', () => {
    expect(resolveDealerForOrder({ stock: 'AP55', customerName: null }, DEALERS)?.name).toBe('Purdy Mazda')
  })
  it('falls back to exact customer-name match when stock is missing', () => {
    expect(resolveDealerForOrder({ stock: null, customerName: 'Sterling Subaru' }, DEALERS)?.name).toBe('Sterling Subaru')
  })
  it('returns null when neither resolves', () => {
    expect(resolveDealerForOrder({ stock: 'Z9', customerName: 'Unknown Lot' }, DEALERS)).toBeNull()
  })
  it('the Job\'s confirmed dealer wins over the stock prefix (BMW VIN suffix starting with S)', () => {
    expect(resolveDealerForOrder({ stock: 'SN123456', customerName: 'BMW of College Station' }, DEALERS)?.name).toBe('BMW of College Station')
  })
  it('a prefix-less dealer is never reached by stock alone', () => {
    expect(resolveDealerForOrder({ stock: 'G0408509', customerName: null }, DEALERS)).toBeNull()
  })
  it('Sterling Jobs still resolve to the same dealer', () => {
    expect(resolveDealerForOrder({ stock: 'S515324', customerName: 'Sterling Auto Group' }, DEALERS)?.name).toBe('Sterling Auto Group')
    expect(resolveDealerForOrder({ stock: 'K518991', customerName: 'Sterling Kia' }, DEALERS)?.name).toBe('Sterling Kia')
    expect(resolveDealerForOrder({ stock: 'S515324', customerName: 'Some Retail Name' }, DEALERS)?.name).toBe('Sterling Auto Group')
  })
})

describe('findStockLineInvoice (recovery + duplicate detection)', () => {
  const invoices = [
    { id: 'i1', docNumber: '1050', descriptions: ['2022 Honda Civic Blue #K1111'] },
    { id: 'i2', docNumber: '1051', descriptions: ['2026 Tesla Model Y White #U685978', '2024 Kia Soul #K2222'] },
  ]
  it('recovers the invoice already carrying the stock line (prevents double charge)', () => {
    expect(findStockLineInvoice('U685978', invoices)?.docNumber).toBe('1051')
  })
  it('is case- and space-insensitive on the stock token', () => {
    expect(findStockLineInvoice('  u685978 ', invoices)?.id).toBe('i2')
  })
  it('returns null when the stock is not on any invoice (safe to write)', () => {
    expect(findStockLineInvoice('U999999', invoices)).toBeNull()
  })
  it('never recovers another stock that only starts with the same letters and digits', () => {
    expect(findStockLineInvoice('K111', invoices)).toBeNull()
  })
  it('returns null for a missing stock', () => {
    expect(findStockLineInvoice(null, invoices)).toBeNull()
  })
})

describe('mapInvoiceStatus', () => {
  it('none when there is no scan', () => {
    expect(mapInvoiceStatus(null)).toBe('none')
  })
  it('linked when synced with a number', () => {
    expect(mapInvoiceStatus({ qbInvoiceNumber: '1051', qbSyncStatus: 'synced' })).toBe('linked')
  })
  it('queued and failed map to retryable states', () => {
    expect(mapInvoiceStatus({ qbInvoiceNumber: null, qbSyncStatus: 'queued' })).toBe('queued')
    expect(mapInvoiceStatus({ qbInvoiceNumber: null, qbSyncStatus: 'error' })).toBe('failed')
  })
  it('does not offer billing for a no-charge redo', () => {
    expect(mapInvoiceStatus({ qbInvoiceNumber: null, qbSyncStatus: 'no_charge' })).toBe('no_charge')
  })
  it('shows ambiguous writes for review and keeps active retries visible', () => {
    expect(mapInvoiceStatus({ qbInvoiceNumber: null, qbSyncStatus: 'needs_review' })).toBe('needs_review')
    expect(mapInvoiceStatus({ qbInvoiceNumber: null, qbSyncStatus: 'writing' })).toBe('needs_review')
    expect(mapInvoiceStatus({ qbInvoiceNumber: null, qbSyncStatus: 'syncing' })).toBe('queued')
  })
  it('pending otherwise', () => {
    expect(mapInvoiceStatus({ qbInvoiceNumber: null, qbSyncStatus: null })).toBe('pending')
  })
})

describe('decideAttachAction', () => {
  it('appends when an eligible invoice exists, else creates', () => {
    expect(decideAttachAction(true)).toBe('appended')
    expect(decideAttachAction(false)).toBe('created')
  })
})
