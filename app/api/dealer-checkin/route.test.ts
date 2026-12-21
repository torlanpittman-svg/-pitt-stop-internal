import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { signEmployeeSession } from '@/apps/auth/employee-session'
import { POST } from './route'

const { checkIn } = vi.hoisted(() => ({ checkIn: vi.fn() }))
vi.mock('@/apps/dealer-checkin/service', () => ({ checkInDealerVehicle: checkIn }))
vi.mock('@/apps/quickbooks/config', () => ({ getEnvironment: () => 'production' }))

async function submit(extra: Record<string, unknown>, signed = true, header = true, ip = '127.0.0.1') {
  const token = signed ? await signEmployeeSession({ key: 'desk', name: 'Desk', role: 'employee' }) : 'no-session'
  return POST(new Request('http://shop.test/api/dealer-checkin', {
    method: 'POST',
    headers: { cookie: 'ps_emp=' + token, 'x-qb-write-approved': String(header), 'x-forwarded-for': ip },
    body: JSON.stringify({ stockNumber: 'T00120', clientRequestId: 'request-1234', rate: 200, ...extra }),
  }))
}

describe('dealer billing approval at the server boundary', () => {
  beforeEach(() => {
    vi.stubEnv('IDENTITY_SECRET', 'test-only-session')
    vi.stubEnv('PIN_TONY', '951271')
    vi.stubEnv('EMPLOYEE_PIN', '1234')
    checkIn.mockReset().mockResolvedValue({ ok: false, outcome: 'duplicate', duplicate: { reason: 'Previous detail' } })
  })
  afterEach(() => vi.unstubAllEnvs())

  it('requires employee auth and the production write header even with a manager PIN', async () => {
    const extra = { managerPin: '951271', dealerContact: 'Rep' }
    expect((await submit(extra, false)).status).toBe(401)
    expect((await submit(extra, true, false)).status).toBe(403)
    expect(checkIn).not.toHaveBeenCalled()
  })
  it('cannot elevate with the old override, a spoofed identity, a pilot flag or a nested approval', async () => {
    const res = await submit({ force: true, approvedBy: 'Fake', dataType: 'test', approval: { name: 'Fake' }, role: 'manager' })
    expect(res.status).toBe(409)
    const [input, approval] = checkIn.mock.calls[0]
    expect(input).toMatchObject({ approvedBy: 'Desk', dataType: 'production' })
    expect(input.force).toBeFalsy()
    expect(input.approval).toBeUndefined()
    expect(approval).toBeUndefined()
  })
  it('uses a single individual manager PIN without passing it to scan storage or changing the session', async () => {
    const res = await submit({ managerPin: '951271', dealerContact: '  Rep  ' })
    expect(checkIn.mock.calls[0][1]).toEqual({ key: 'tony', name: 'Tony', dealerContact: 'Rep' })
    expect(JSON.stringify(checkIn.mock.calls)).not.toContain('951271')
    expect(await res.text()).not.toContain('951271')
    expect(res.headers.get('set-cookie')).toBeNull()
  })
  it('throttles repeated PIN guessing without blocking other devices', async () => {
    const pinFrom = (pin: string, ip: string) => submit({ managerPin: pin, dealerContact: 'Rep' }, true, true, ip)
    for (let i = 0; i < 8; i++) expect((await pinFrom('0000', '192.0.2.2')).status).toBe(403)
    expect((await pinFrom('951271', '192.0.2.2')).status).toBe(429)
    expect(checkIn).not.toHaveBeenCalled()
    expect((await pinFrom('951271', '192.0.2.3')).status).toBe(409)
    expect(checkIn).toHaveBeenCalledTimes(1)
  })
  it('rejects an incorrect or shared PIN, missing dealer authorization and missing stock', async () => {
    expect((await submit({ managerPin:'1234', dealerContact:'Rep' })).status).toBe(403)
    expect((await submit({ managerPin:'00000001', dealerContact:'Rep' })).status).toBe(403)
    expect((await submit({ managerPin:'951271', dealerContact:'   ' })).status).toBe(400)
    expect((await submit({ stockNumber: '  ' })).status).toBe(400)
    expect((await submit({ stockNumber: '#- ' })).status).toBe(400)
    expect((await submit({ clientRequestId: null })).status).toBe(400)
    expect((await submit({ rate: 0 })).status).toBe(400)
    expect((await submit({ rate: 1.999 })).status).toBe(400)
    expect((await submit({ rate: 0, noCharge: true, managerPin: '951271', dealerContact: 'Rep' })).status).toBe(400)
    expect((await submit({ noCharge: true, rate: 200 })).status).toBe(400)
    expect(checkIn).not.toHaveBeenCalled()
  })
})
