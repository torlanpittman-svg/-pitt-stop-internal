import { NextResponse } from 'next/server'
import { getEmployeePin, resolveIdentityByPin } from '@/apps/auth/employee-session'
import { isManagerRole } from '@/apps/auth/employee-guard'

// Same per-instance protection as PIN sign-in. Approval never mints or elevates a session.
const failures = new Map<string, { count: number; until: number }>()
const windowMs = 10 * 60_000

export function verifyRepeatApproval(req: Request, pin: unknown, contact: unknown) {
  if (pin === undefined && contact === undefined) return undefined
  if (typeof contact !== 'string' || !contact.trim() || contact.length > 100 || /[\x00-\x1f]/.test(contact)) {
    return NextResponse.json({ ok: false, error: 'Enter the name of the person at the dealership who approved this charge.' }, { status: 400 })
  }
  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown'
  const now = Date.now()
  for (const [key, record] of failures) if (record.until <= now) failures.delete(key)
  const attempts = failures.get(ip) ?? { count: 0, until: now + windowMs }
  if (attempts.count >= 8) {
    return NextResponse.json({ ok: false, error: 'Too many PIN attempts. Wait ten minutes and try again.' }, { status: 429 })
  }
  const actor = typeof pin === 'string' && pin !== getEmployeePin() ? resolveIdentityByPin(pin) : null
  if (!actor || !isManagerRole(actor.role)) {
    failures.set(ip, { ...attempts, count: attempts.count + 1 })
    return NextResponse.json({ ok: false, error: 'Manager PIN not accepted. Ask a manager to enter their individual PIN.' }, { status: 403 })
  }
  failures.delete(ip)
  return { key: actor.key, name: actor.name, dealerContact: contact.trim() }
}
