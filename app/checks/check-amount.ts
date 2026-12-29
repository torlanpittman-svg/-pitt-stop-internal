import { formatAmount } from '@/apps/checks/amount-words'

// Reject signs, broken grouping, trailing text and fractional cents. Never
// round or silently strip a character from a manager's payment amount.
export function parseCheckAmount(value: string): number | null {
  const match = /^\$?(?:(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d{1,2}))?|\.(\d{1,2}))$/.exec(value.trim())
  if (!match) return null
  const dollars = Number((match[1] ?? '0').replaceAll(',', ''))
  const cents = dollars * 100 + Number((match[2] ?? match[3] ?? '').padEnd(2, '0'))
  return cents > 0 && cents <= 10_000_000 ? cents : null
}

export const checkAmountLabel = (cents: number | null) => cents === null ? 'Amount pending' : formatAmount(cents)
