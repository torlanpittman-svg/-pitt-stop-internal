import { describe, it, expect } from 'vitest'
import { correctedLineDescription, diffVehicle, qbSyncDecision, replaceStockInNotes, resolveColorEdit, stockLineToken } from './correction'

describe('correctedLineDescription', () => {
  it('builds YEAR MAKE MODEL COLOR #STOCK (the corrected GMC 1500 example)', () => {
    expect(correctedLineDescription({ year: '2024', make: 'GMC', model: '1500', stockNumber: 'AP12345' }, 'White'))
      .toBe('2024 GMC 1500 White #AP12345')
  })
  it('omits empty segments', () => {
    expect(correctedLineDescription({ year: '2024', make: 'GMC', model: '1500' }, null))
      .toBe('2024 GMC 1500')
  })
})

describe('diffVehicle', () => {
  it('lists only changed fields with old/new', () => {
    const d = diffVehicle(
      { year: '2024', make: 'GMC', model: '1300', vin: 'V1', stockNumber: 'AP12345' },
      { year: '2024', make: 'GMC', model: '1500', vin: 'V1', stockNumber: 'AP12345' },
    )
    expect(d.changed).toEqual(['model'])
    expect(d.old).toEqual({ model: '1300' })
    expect(d.new).toEqual({ model: '1500' })
  })
  it('treats null/blank/whitespace as unchanged', () => {
    expect(diffVehicle({ make: 'GMC', model: null }, { make: ' GMC ', model: '' }).changed).toEqual([])
  })
})

describe('qbSyncDecision', () => {
  const base = { qbLineId: 'L1', qbInvoiceNumber: '100810', qbSyncStatus: 'synced' }
  it('update when a synced line exists and the description changed', () => {
    expect(qbSyncDecision({ ...base, oldDescription: '2024 GMC 1300 #AP1', newDescription: '2024 GMC 1500 #AP1' })).toBe('update')
  })
  it('no_change when the description is identical (e.g. only VIN edited)', () => {
    expect(qbSyncDecision({ ...base, oldDescription: '2024 GMC 1500 #AP1', newDescription: '2024 GMC 1500 #AP1' })).toBe('no_change')
  })
  it('not_linked when there is no synced dealer invoice line', () => {
    expect(qbSyncDecision({ qbLineId: null, qbInvoiceNumber: null, qbSyncStatus: null, oldDescription: 'a', newDescription: 'b' })).toBe('not_linked')
    expect(qbSyncDecision({ ...base, qbSyncStatus: 'queued', oldDescription: 'a', newDescription: 'b' })).toBe('not_linked')
    expect(qbSyncDecision({ ...base, qbLineId: null, oldDescription: 'a', newDescription: 'b' })).toBe('not_linked')
  })
})

describe('qbSyncDecision — no stored line id (dealer check-in never stores one)', () => {
  const base = { qbLineId: null, qbInvoiceNumber: '100995', qbSyncStatus: 'synced', oldDescription: '2020 Subaru Outback #W129792', newDescription: '2020 Subaru Outback #K129792' }
  it('update when the old stock can identify the line', () => {
    expect(qbSyncDecision({ ...base, oldStockNumber: 'W129792' })).toBe('update')
  })
  it('not_linked when there is neither a line id nor an old stock', () => {
    expect(qbSyncDecision({ ...base, oldStockNumber: null })).toBe('not_linked')
    expect(qbSyncDecision({ ...base, oldStockNumber: '  ' })).toBe('not_linked')
  })
  it('still never touches a hand-made invoice or an unsynced scan', () => {
    expect(qbSyncDecision({ ...base, oldStockNumber: 'W129792', qbInvoiceExternal: true })).toBe('not_linked')
    expect(qbSyncDecision({ ...base, oldStockNumber: 'W129792', qbSyncStatus: 'queued' })).toBe('not_linked')
  })
})

describe('replaceStockInNotes — the Work Board card reads the stock from the notes', () => {
  it('rewrites only the Stock segment', () => {
    expect(replaceStockInNotes('Stock: W129792 | Invoice: 100995 | Sterling Kia', 'K129792'))
      .toBe('Stock: K129792 | Invoice: 100995 | Sterling Kia')
  })
  it('keeps appended notes and handles a stock-only note', () => {
    expect(replaceStockInNotes('Stock: W1 | Invoice: 5 | Kia | customer waiting', 'K1')).toBe('Stock: K1 | Invoice: 5 | Kia | customer waiting')
    expect(replaceStockInNotes('Stock: W1', 'K1')).toBe('Stock: K1')
    expect(replaceStockInNotes('Stock: n/a | Invoice: queued | Kia', 'K1')).toBe('Stock: K1 | Invoice: queued | Kia')
  })
  it('a cleared stock reads n/a, as check-in writes it', () => {
    expect(replaceStockInNotes('Stock: W1 | Invoice: 5 | Kia', null)).toBe('Stock: n/a | Invoice: 5 | Kia')
  })
  it('never invents a Stock segment', () => {
    expect(replaceStockInNotes('customer waiting', 'K1')).toBe('customer waiting')
    expect(replaceStockInNotes(null, 'K1')).toBeNull()
  })
})

describe('stockLineToken', () => {
  it('is #STOCK, or null without a stock', () => {
    expect(stockLineToken(' W129792 ')).toBe('#W129792')
    expect(stockLineToken('')).toBeNull()
    expect(stockLineToken(null)).toBeNull()
  })
})

describe('qbSyncDecision — hand-made QuickBooks invoice (qb_invoice_external)', () => {
  it('never rewrites a line on an externally managed invoice, even when fully linked and changed', () => {
    expect(qbSyncDecision({
      qbLineId: '1', qbInvoiceNumber: '100937', qbSyncStatus: 'synced', qbInvoiceExternal: true,
      oldDescription: '2026 Kia Sorento Panthera #TG481851', newDescription: '2026 Kia Sorento Black #TG481851',
    })).toBe('not_linked')
  })
  it('false/absent flag keeps the existing behaviour', () => {
    const base = { qbLineId: '1', qbInvoiceNumber: '100931', qbSyncStatus: 'synced', oldDescription: 'a #K1', newDescription: 'b #K1' }
    expect(qbSyncDecision({ ...base, qbInvoiceExternal: false })).toBe('update')
    expect(qbSyncDecision(base)).toBe('update')
  })
})

describe('resolveColorEdit', () => {
  it('a dealer color fix changes the invoice line description', () => {
    const c = resolveColorEdit({ submitted: 'White', scanColor: 'Other', vehicleColor: 'Other' })
    expect(c).toEqual({ oldColor: 'Other', newColor: 'White', changed: true })
    const f = { year: '2020', make: 'Subaru', model: 'Outback', stockNumber: 'K129792' }
    expect(correctedLineDescription(f, c.oldColor)).toBe('2020 Subaru Outback Other #K129792')
    expect(correctedLineDescription(f, c.newColor)).toBe('2020 Subaru Outback White #K129792')
    expect(qbSyncDecision({ qbLineId: null, qbInvoiceNumber: '100974', qbSyncStatus: 'synced', oldStockNumber: 'K129792',
      oldDescription: correctedLineDescription(f, c.oldColor), newDescription: correctedLineDescription(f, c.newColor) })).toBe('update')
  })
  it('the scan color is the one on file for a dealer Job; the vehicle color otherwise', () => {
    expect(resolveColorEdit({ submitted: 'Red', scanColor: 'Red', vehicleColor: 'Blue' }).changed).toBe(false)
    expect(resolveColorEdit({ submitted: 'Red', scanColor: null, vehicleColor: 'Blue' })).toEqual({ oldColor: 'Blue', newColor: 'Red', changed: true })
  })
  it('no color submitted → color is left alone', () => {
    expect(resolveColorEdit({ submitted: undefined, scanColor: 'Red' })).toEqual({ oldColor: 'Red', newColor: 'Red', changed: false })
  })
  it('blank clears it; whitespace and same value are not a change', () => {
    expect(resolveColorEdit({ submitted: '  ', scanColor: 'Red' })).toEqual({ oldColor: 'Red', newColor: null, changed: true })
    expect(resolveColorEdit({ submitted: ' Red ', scanColor: 'Red' }).changed).toBe(false)
    expect(resolveColorEdit({ submitted: '', scanColor: null, vehicleColor: null }).changed).toBe(false)
  })
})
