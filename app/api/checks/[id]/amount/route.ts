/** Set the handwritten amount once, then record that same check. No printing or new number here. */
import { NextResponse } from 'next/server'
import { managerFromRequest } from '@/apps/checks/authz'
import { getCheckView } from '@/apps/checks/db'
import { CheckValidationError, finalizeCheckAmount } from '@/apps/checks/service'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const actor = await managerFromRequest(req)
  if (!actor) return NextResponse.json({ error: 'forbidden' }, { status: 403 })
  const { id } = await params
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id)) {
    return NextResponse.json({ error: 'invalid_id' }, { status: 400 })
  }
  const body: unknown = await req.json().catch(() => null)
  if (!body || typeof body !== 'object' || !('amountCents' in body) || Object.keys(body).length !== 1) {
    return NextResponse.json({ error: 'invalid_body', message: 'Submit only the amount written on this check.' }, { status: 400 })
  }
  try {
    const result = await finalizeCheckAmount(id, body.amountCents, { key: actor.key, name: actor.name })
    return NextResponse.json({ ok: result.recorded, ...result, check: await getCheckView(id) })
  } catch (e) {
    // The amount can be durable even when a connection error prevented posting. Return the
    // current row so the manager can retry the same check without entering a different total.
    const check = await getCheckView(id).catch(() => null)
    if (e instanceof CheckValidationError) {
      const status = e.code === 'not_found' ? 404 : e.code === 'amount_conflict' ? 409 : 400
      return NextResponse.json({ error: e.code, message: e.message, check }, { status })
    }
    return NextResponse.json({ error: 'server_error', message: 'Reopen this check to verify the amount and QuickBooks status before retrying.', check }, { status: 500 })
  }
}
