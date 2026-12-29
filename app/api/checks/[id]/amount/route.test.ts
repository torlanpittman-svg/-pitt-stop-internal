import { vi, beforeEach, afterEach, describe, expect, it } from 'vitest'
import { NextRequest } from 'next/server'
import { EMP_COOKIE, signEmployeeSession } from '@/apps/auth/employee-session'
import { proxy } from '@/proxy'
import { POST } from './route'
import { CheckValidationError } from '@/apps/checks/service'

const mocks = vi.hoisted(() => ({ finalize: vi.fn(), view: vi.fn() }))
vi.mock('@/apps/checks/db', () => ({ getCheckView: mocks.view }))
vi.mock('@/apps/checks/service', () => {
  class CheckValidationError extends Error { constructor(message: string, public code: string) { super(message) } }
  return { finalizeCheckAmount: mocks.finalize, CheckValidationError }
})

const id = '12345678-1234-4000-8000-123456789012'
const params = { params: Promise.resolve({ id }) }
const manager = { key: 'torlan', name: 'Torlan', role: 'manager' as const }
const employee = { key: 'test', name: 'Test', role: 'employee' as const }
function request(token: string, body: unknown = { amountCents: 34099 }) {
  return new NextRequest(`https://os.example.test/api/checks/${id}/amount`, {
    method: 'POST', headers: { 'content-type': 'application/json', cookie: `${EMP_COOKIE}=${token}` },
    body: JSON.stringify(body),
  })
}
beforeEach(() => {
  vi.stubEnv('IDENTITY_SECRET', 'test-secret')
  vi.stubEnv('ADMIN_PASSWORD', 'test-password')
  vi.stubEnv('PIN_TORLAN', '4003')
  mocks.finalize.mockReset().mockResolvedValue({ recorded: true })
  mocks.view.mockReset().mockResolvedValue({ id, amountCents: 34099 })
})
afterEach(() => vi.unstubAllEnvs())

describe('POST /api/checks/[id]/amount', () => {
  it('uses the signed manager and the original check id', async () => {
    const req = request(await signEmployeeSession(manager))
    expect((await proxy(req)).headers.get('x-middleware-next')).toBe('1')
    const res = await POST(req, params)
    expect(await res.json()).toMatchObject({ recorded: true, check: { id, amountCents: 34099 } })
    expect(mocks.finalize).toHaveBeenCalledWith(id, 34099, { key: 'torlan', name: 'Torlan' })
  })
  it('denies anonymous, invalid, shared PIN, and employee access without revealing a check', async () => {
    for (const token of ['', 'invalid', await signEmployeeSession(null), await signEmployeeSession(employee)]) {
      expect((await POST(request(token), params)).status).toBe(403)
    }
    expect(mocks.finalize).not.toHaveBeenCalled()
    expect(mocks.view).not.toHaveBeenCalled()
  })
  it('rejects malformed IDs and attempts to replace the payee, actor or check', async () => {
    const token = await signEmployeeSession(manager)
    expect((await POST(request(token), { params: Promise.resolve({ id: 'not-a-uuid' }) })).status).toBe(400)
    for (const body of [null, {}, { amountCents: 111, payeeName: 'Other' }, { amountCents: 111, id }, { amountCents: 111, actor: 'Other' }]) {
      expect((await POST(request(token, body), params)).status).toBe(400)
    }
    expect(mocks.finalize).not.toHaveBeenCalled()
  })
  it('returns the saved amount when another manager won the race', async () => {
    mocks.finalize.mockRejectedValueOnce(new CheckValidationError('Already set', 'amount_conflict'))
    const res = await POST(request(await signEmployeeSession(manager), { amountCents: 1100 }), params)
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ error: 'amount_conflict', check: { amountCents: 34099 } })
  })
})
