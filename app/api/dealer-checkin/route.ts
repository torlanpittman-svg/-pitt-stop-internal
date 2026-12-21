/**
 * POST /api/dealer-checkin
 * Confirm a dealer check-in ("Looks Good"): writes the QB invoice line and
 * creates the Work Board order via the orchestration service.
 *
 * Production-write guard: on the production QuickBooks environment this refuses
 * unless X-QB-Write-Approved: true is present, so a real invoice is never
 * created without an explicit, deliberate approval header. Sandbox runs freely.
 */
import { NextResponse } from 'next/server'
import { checkInDealerVehicle, type CheckInInput } from '@/apps/dealer-checkin/service'
import { getEnvironment } from '@/apps/quickbooks/config'
import { z } from 'zod'
import { verifyRepeatApproval } from './approval'
import { employeeAuthorizedFromRequest, authenticatedActorFromRequest } from '@/apps/auth/employee-guard'
import { logger } from '@/platform/logger'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// Only accept scan fields. The server supplies identity, production scope and approval separately.
const text = z.string().nullish()
const checkInBody = z.object({
  stockNumber: z.string().trim().min(1).max(100).regex(/^[a-zA-Z0-9# \u2010-\u2015-]+$/).regex(/[a-zA-Z0-9]/),
  clientRequestId: z.string().min(8).max(100).regex(/^[a-zA-Z0-9_-]+$/),
  stockSource: text, stockConfidence: z.number().int().nullish(),
  vin: text, vinSource: text, vinConfidence: z.number().int().nullish(),
  year: text, make: text, model: text, color: text, tagColor: text,
  dealershipId: text, ocrDealershipId: text, ocrDealershipName: text,
  photoUrl: text, cropUrl: text, imageHash: text, rawOcr: z.unknown().optional(),
  ocrValues: z.record(z.string(), z.unknown()).nullish(),
  rate: z.number().nonnegative().max(2_147_483_647).multipleOf(0.01).nullish(), scanDurationMs: z.number().int().nullish(),
  urgent: z.boolean().optional(), noCharge: z.boolean().optional(),
  managerPin: z.unknown().optional(), dealerContact: z.unknown().optional(),
}).refine(({ noCharge, rate, managerPin, dealerContact }) =>
  noCharge ? rate === 0 && managerPin === undefined && dealerContact === undefined : rate !== 0
)

export async function POST(req: Request) {
  try {
    // Defense-in-depth (proxy.ts is the primary gate): no unauthenticated dealer check-in / QB write.
    if (!(await employeeAuthorizedFromRequest(req))) {
      return NextResponse.json({ ok: false, error: 'Sign in required' }, { status: 401 })
    }
    if (getEnvironment() === 'production' && req.headers.get('x-qb-write-approved') !== 'true') {
      return NextResponse.json(
        { ok: false, error: 'Production QuickBooks write requires explicit approval (X-QB-Write-Approved header).' },
        { status: 403 }
      )
    }
    const parsed = checkInBody.safeParse(await req.json().catch(() => null))
    if (!parsed.success) {
      return NextResponse.json({ ok: false, error: 'Check the stock number and price, then retry. Refresh the page if needed.' }, { status: 400 })
    }
    const { managerPin, dealerContact, ...fields } = parsed.data
    const approval = verifyRepeatApproval(req, managerPin, dealerContact)
    if (approval instanceof Response) return approval
    const operator = await authenticatedActorFromRequest(req)
    const input: CheckInInput = { ...fields, dataType: 'production', approvedBy: operator?.name ?? null }
    const result = await checkInDealerVehicle(input, approval)
    const httpStatus = result.ok ? 200 : result.outcome === 'duplicate' ? 409 : result.outcome === 'pricing_prompt_required' ? 200 : 422
    return NextResponse.json(result, { status: httpStatus })
  } catch {
    // Last-resort guard: log internally, never leak the raw error to the phone.
    const ref = Math.random().toString(36).slice(2, 8).toUpperCase()
    logger.error('dealer-checkin:route', 'checkin.unhandled', { ref })
    return NextResponse.json(
      { ok: false, outcome: 'error', error: `Could not complete the check-in. Please retry or contact support. Reference: ${ref}` },
      { status: 500 }
    )
  }
}
