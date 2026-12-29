import { describe, expect, it } from 'vitest'
import { checkAmountLabel, parseCheckAmount } from './check-amount'

describe('Check amount entry', () => {
  it.each([
    ['0.01', 1], ['.5', 50], ['45', 4500], ['001.25', 125], ['10.07', 1007],
    [' $1,200.2 ', 120020], ['100,000.00', 10000000],
  ] as const)('reads %s as exact cents', (value, cents) => {
    expect(parseCheckAmount(value)).toBe(cents)
  })

  it.each(['', '0', '0.00', '-1', '$-2.10', '+5', '(25)', '1.234', '1.2.3', '.', '10.', '12abc',
    '1e2', '1 2', '1,2', '10,00.00', '1,234,567', '100000.01', 'Infinity', '  '])('rejects %j', (value) => {
    expect(parseCheckAmount(value)).toBeNull()
  })

  it('distinguishes an unknown amount from a dollar value', () => {
    expect(checkAmountLabel(null)).toBe('Amount pending')
    expect(checkAmountLabel(123456)).toBe('$1,234.56')
  })
})
