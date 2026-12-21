'use client'

/**
 * Dealer Check-In — Take Photo / Upload Photo → clean, editable review → send.
 *
 * Both entry options feed the SAME pipeline: image → /api/dealer-checkin/ocr
 * (stores the original tag image + returns OCR fields) → a clean review screen
 * where every field is editable. The employee's confirmed values are the source
 * of truth. Repeat charges require an individual manager PIN.
 * No-charge redos go only to the Work Board.
 *
 * The review screen intentionally shows NO confidence scores or OCR internals.
 */
import { useState, useRef, useEffect, useCallback } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { resolveBack } from '@/app/components/back-origin'
import NavHeader from '@/app/components/NavHeader'
import { newClientRequestId, blankFields } from '@/apps/dealer-checkin/scan-session'
import { sanitizePriceText, priceFieldValue, resolvePrice, type PriceText } from '@/apps/dealer-checkin/price-input'
import PhotoInput from '@/app/components/PhotoInput'
import AddDealerForm from '@/app/components/AddDealerForm'
import RepeatApproval, { type RepeatDecision } from './RepeatApproval'
import CheckInProgress from './CheckInProgress'
import { VIN_SUFFIX_STOCK_RE } from '@/apps/dealer-checkin/rules'

type Phase = 'entry' | 'camera' | 'processing' | 'review' | 'submitting' | 'done'

interface Preview {
  ok: boolean
  dealership: { id: string; name: string; qbCustomerId: string | null } | null
  vehicle: Record<string, string | null | undefined>
  linePreview: string
  pricing: { promptRequired: boolean; signals: string[]; standardRate: number; newVehicleRate: number; defaultRate: number }
  invoiceTarget: { action: 'append' | 'create'; invoiceNumber?: string | null }
  duplicate: { kind?: string; reason: string; existingInvoiceNumber?: string | null; existingOrderId?: string } | null
  warnings: string[]
}

interface Fields {
  stockNumber: string
  year: string
  make: string
  model: string
  color: string
}

interface DealerOption { dealershipId: string; name: string; qbCustomerId: string; stockPrefix: string | null }

const ADD_DEALER = '__add_dealer__'

// A stock number is a letter prefix followed by digits (e.g. K1234, S72951).
const STOCK_RE = /^[A-Za-z]{1,3}[- ]?\d{2,}$/

export default function DealerCheckInFlow({ canManageDealers = false }: { canManageDealers?: boolean }) {
  const router = useRouter()
  // Back target: Check In when reached via Smart Check-In (?from=check-in), else Work Board fallback.
  const backTarget = resolveBack(useSearchParams().get('from'), { href: '/work-board', label: 'Work Board' })
  const videoRef = useRef<HTMLVideoElement>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const submittingRef = useRef(false)
  const startedAt = useRef(0)
  const previewTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const previewSeq = useRef(0)
  const objectUrlRef = useRef<string | null>(null)          // local preview URL to revoke
  const clientRequestIdRef = useRef<string>(newClientRequestId()) // idempotency key per scan

  const [phase, setPhase] = useState<Phase>('entry')
  const [camReady, setCamReady] = useState(false)
  const [camFailed, setCamFailed] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // captured image + OCR
  const [imageUrl, setImageUrl] = useState<string | null>(null) // Blob URL (or local object URL for display)
  const [storedUrl, setStoredUrl] = useState<string | null>(null) // persisted Blob URL (audit)
  const [imageHash, setImageHash] = useState<string | null>(null)
  const [rawOcr, setRawOcr] = useState<unknown>(null)
  const [ocrValues, setOcrValues] = useState<Record<string, unknown> | null>(null)
  const [vin, setVin] = useState<string | null>(null)

  // editable, employee-owned fields (source of truth)
  const [fields, setFields] = useState<Fields>({ stockNumber: '', year: '', make: '', model: '', color: '' })
  const [preview, setPreview] = useState<Preview | null>(null)
  const [resolving, setResolving] = useState(false)
  const [previewFailed, setPreviewFailed] = useState(false)
  const [submittingRedo, setSubmittingRedo] = useState(false)

  // Dealer override: full configured list + the operator's explicit choice (source
  // of truth once set) + the dealer the OCR/stock originally implied (for audit).
  const [dealers, setDealers] = useState<DealerOption[]>([])
  const [selectedDealerId, setSelectedDealerId] = useState<string | null>(null)
  const [ocrDealer, setOcrDealer] = useState<{ id: string; name: string; qbCustomerId: string | null } | null>(null)
  // Dealer pricing defaults to the standard/default rate; the employee adjusts the Price field before
  // confirming when a vehicle needs a different rate (e.g. a new Sterling Auto vehicle at $125). The old
  // "$125 shortcut" toggle was removed in favor of that editable price. Stays false (drives rate/tagColor);
  // the setter is still used by the scan-reset paths below.
  const [newVehicle, setNewVehicle] = useState(false)
  // Operator's price TEXT. null = untouched (suggested rate applies); '' = cleared mid-edit, which must
  // stay empty — never fall back to the suggested rate (that fallback caused 200 → "200125").
  const [priceOverride, setPriceOverride] = useState<PriceText>(null)
  const [priceErrorShown, setPriceErrorShown] = useState(false)
  const priceInputRef = useRef<HTMLInputElement>(null)
  const [overrideFormat, setOverrideFormat] = useState(false)
  const [urgent, setUrgent] = useState(false)

  const [writeResult, setWriteResult] = useState<
    { outcome: string; invoiceNumber: string | null; action?: string; serviceOrderId: string } | null
  >(null)

  const stopCamera = useCallback(() => {
    streamRef.current?.getTracks().forEach((t) => t.stop())
    streamRef.current = null
    setCamReady(false)
  }, [])

  // ── Camera lifecycle (only while in the 'camera' phase) ─────────────────────
  useEffect(() => {
    if (phase !== 'camera') return
    let cancelled = false
    ;(async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) throw new Error('camera unavailable')
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
        })
        if (cancelled) { stream.getTracks().forEach((t) => t.stop()); return }
        streamRef.current = stream
        const v = videoRef.current!
        v.srcObject = stream
        await v.play()
        setCamReady(true)
      } catch {
        setCamFailed(true)
      }
    })()
    return () => { cancelled = true; stopCamera() }
  }, [phase, stopCamera])

  // ── Dealer list for the override dropdown (configured customer list) ─────────
  const loadDealers = useCallback(async () => {
    try {
      const res = await fetch('/api/vehicle-entry/dealerships')
      const rows = (await res.json()) as Array<{ id: string; name: string; qbCustomerId?: string | null; stockPrefix?: string | null }>
      const seen = new Set<string>()
      const opts: DealerOption[] = []
      for (const r of rows) {
        if (!r.qbCustomerId || seen.has(r.name)) continue // one entry per dealer/customer
        seen.add(r.name)
        opts.push({ dealershipId: r.id, name: r.name, qbCustomerId: r.qbCustomerId, stockPrefix: r.stockPrefix ?? null })
      }
      opts.sort((a, b) => a.name.localeCompare(b.name))
      setDealers(opts)
    } catch { /* dropdown stays empty; dealer still resolves from the stock prefix */ }
  }, [])
  useEffect(() => {
    const timer = setTimeout(loadDealers, 0)
    return () => clearTimeout(timer)
  }, [loadDealers])
  const [addingDealer, setAddingDealer] = useState(false)

  const captureFrame = useCallback((): Promise<Blob | null> => {
    return new Promise((resolve) => {
      const v = videoRef.current
      if (!v) return resolve(null)
      const canvas = document.createElement('canvas')
      canvas.width = v.videoWidth
      canvas.height = v.videoHeight
      const ctx = canvas.getContext('2d')
      if (!ctx) return resolve(null)
      ctx.drawImage(v, 0, 0)
      canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.9)
    })
  }, [])

  // Optional VIN decode from the same image — enriches year/make/model if blank.
  const enrichVin = useCallback(async (file: Blob, requestId: string) => {
    try {
      const form = new FormData()
      form.append('vinImage', new File([file], 'vin.jpg', { type: 'image/jpeg' }))
      const res = await fetch('/api/workflow/vin', { method: 'POST', body: form })
      if (!res.ok) return
      const d = await res.json()
      if (clientRequestIdRef.current !== requestId) return
      if (d.vin) setVin(d.vin)
      setFields((f) => ({
        ...f,
        year: f.year || (d.year ?? ''),
        make: f.make || (d.make ?? ''),
        model: f.model || (d.model ?? ''),
      }))
    } catch { /* enrichment is best-effort */ }
  }, [])

  // Resolve dealer + pricing + invoice target (read-only). When dealershipId is
  // given, the chosen dealer overrides the stock-prefix match. Returns the preview.
  const runPreview = useCallback(async (
    stockNumber: string, isNewVehicle: boolean, dealershipId?: string | null,
  ): Promise<Preview | null> => {
    // Only the LATEST request may update the screen: a slower stock-prefix preview that
    // returns after the operator picked a dealer must not paint the old dealer back.
    const seq = ++previewSeq.current
    setPreview(null)
    setPreviewFailed(false)
    setError(null)
    setResolving(true)
    try {
      const res = await fetch('/api/dealer-checkin/preview', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stockNumber, tagColor: isNewVehicle ? 'white' : 'yellow', dealershipId: dealershipId ?? undefined }),
      })
      if (!res.ok) throw new Error('Preview unavailable')
      const p = (await res.json()) as Preview
      if (seq !== previewSeq.current) return null
      setPreview(p)
      return p
    } catch {
      if (seq === previewSeq.current) setPreviewFailed(true)
      return null
    } finally { if (seq === previewSeq.current) setResolving(false) }
  }, [])

  // ── Shared pipeline: image → OCR + store → review ───────────────────────────
  const processImage = useCallback(async (file: Blob) => {
    // Fresh scan: drop every trace of any prior/abandoned scan and mint a new
    // idempotency key so stale state can never leak into this one.
    if (previewTimer.current) { clearTimeout(previewTimer.current); previewTimer.current = null }
    if (objectUrlRef.current) { URL.revokeObjectURL(objectUrlRef.current); objectUrlRef.current = null }
    submittingRef.current = false
    const requestId = newClientRequestId()
    clientRequestIdRef.current = requestId
    setPreview(null); setSelectedDealerId(null); setOcrDealer(null); setVin(null)
    setNewVehicle(false); setPriceOverride(null); setPriceErrorShown(false); setOverrideFormat(false); setUrgent(false); setWriteResult(null)
    setImageHash(null); setRawOcr(null); setOcrValues(null); setStoredUrl(null); setFields(blankFields())
    setPhase('processing'); setError(null)
    startedAt.current = Date.now()
    // Instant LOCAL preview — this is what stays visible through editing. It is
    // offline-safe and can never 404, unlike the remote Blob URL.
    const localUrl = URL.createObjectURL(file)
    objectUrlRef.current = localUrl
    setImageUrl(localUrl)
    try {
      const form = new FormData()
      form.append('tagImage', new File([file], 'tag.jpg', { type: 'image/jpeg' }))
      const res = await fetch('/api/dealer-checkin/ocr', { method: 'POST', body: form })
      const d = await res.json()
      if (clientRequestIdRef.current !== requestId) return
      if (!res.ok || d.ok === false) throw new Error(d.error || 'Could not read the tag')

      // Keep the Blob URL only for the audit payload — do NOT swap it into the
      // on-screen preview (a slow/failed Blob load must not blank the image).
      if (d.photoUrl) setStoredUrl(d.photoUrl)
      setImageHash(d.imageHash ?? null)
      setRawOcr(d.rawOcr ?? null)
      const ocr = {
        stockNumber: d.stockNumber ?? '', year: d.year ?? '', make: d.make ?? '',
        model: d.model ?? '', color: d.color ?? '',
      }
      setOcrValues(ocr)
      setFields({
        stockNumber: ocr.stockNumber, year: ocr.year, make: ocr.make, model: ocr.model, color: ocr.color,
      })

      // background VIN enrichment (non-blocking) — only fills empty vehicle fields
      void enrichVin(file, requestId)

      // Default the Dealer field to whatever the stock/OCR implies; remember it so
      // an operator override can be recorded against it.
      setSelectedDealerId(null)
      const p = await runPreview(ocr.stockNumber, false)
      if (clientRequestIdRef.current !== requestId) return
      setOcrDealer(p?.dealership ?? null)
      setPhase('review')
    } catch (err) {
      if (clientRequestIdRef.current !== requestId) return
      setError(err instanceof Error ? err.message : String(err))
      setPhase('entry')
    }
  }, [enrichVin, runPreview])

  // Debounced re-resolve when the stock number changes. If the operator has
  // explicitly chosen a dealer, that choice persists (source of truth); otherwise
  // the dealer follows the new stock prefix.
  const onStockChange = useCallback((value: string) => {
    previewSeq.current++
    setPreview(null); setPreviewFailed(false); setError(null); setResolving(true)
    setFields((f) => ({ ...f, stockNumber: value }))
    setOverrideFormat(false)
    if (previewTimer.current) clearTimeout(previewTimer.current)
    previewTimer.current = setTimeout(() => { void runPreview(value, newVehicle, selectedDealerId ?? undefined) }, 450)
  }, [runPreview, newVehicle, selectedDealerId])

  // Operator picks a different dealer → it becomes the source of truth; re-resolve
  // pricing / invoice target / duplicate against the chosen customer.
  const onDealerChange = useCallback((dealershipId: string) => {
    if (!dealershipId) return
    if (dealershipId === ADD_DEALER) { setAddingDealer(true); return }
    setSelectedDealerId(dealershipId)
    if (previewTimer.current) clearTimeout(previewTimer.current)
    void runPreview(fields.stockNumber, newVehicle, dealershipId)
  }, [runPreview, fields.stockNumber, newVehicle])

  // ── Entry actions ───────────────────────────────────────────────────────────
  const onCapture = useCallback(async () => {
    const blob = await captureFrame()
    stopCamera()
    if (blob) void processImage(blob)
    else { setError('Capture failed — try again.'); setPhase('entry') }
  }, [captureFrame, processImage, stopCamera])

  // Clear ALL scan-specific state so nothing leaks into the next scan. Optionally
  // abandon the orphaned Blob image from an unconfirmed scan (best-effort).
  const clearScanState = useCallback((abandonBlob = false) => {
    if (previewTimer.current) { clearTimeout(previewTimer.current); previewTimer.current = null }
    if (objectUrlRef.current) { URL.revokeObjectURL(objectUrlRef.current); objectUrlRef.current = null }
    submittingRef.current = false
    previewSeq.current++
    setResolving(false); setPreviewFailed(false)
    // An abandoned (never-confirmed) upload leaves an orphaned Blob → clean it up.
    if (abandonBlob && storedUrl && !writeResult) {
      void fetch('/api/dealer-checkin/abandon', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ photoUrl: storedUrl }),
      }).catch(() => {})
    }
    clientRequestIdRef.current = newClientRequestId()
    setPreview(null); setError(null); setNewVehicle(false); setPriceOverride(null); setPriceErrorShown(false)
    setOverrideFormat(false); setUrgent(false); setWriteResult(null); setVin(null)
    setImageUrl(null); setStoredUrl(null); setImageHash(null); setRawOcr(null); setOcrValues(null)
    setSelectedDealerId(null); setOcrDealer(null)
    setFields(blankFields())
  }, [storedUrl, writeResult])

  // "Start Over" / back out — discard the draft and return to a clean entry screen.
  const reset = useCallback(() => {
    clearScanState(true)
    setPhase('entry')
  }, [clearScanState])

  // Manual entry — vehicles without a photographable key tag. Skip the camera/OCR
  // entirely and go straight to the SAME editable review → confirm pipeline with
  // blank fields (no image). Everything downstream — dealer resolve by stock prefix,
  // pricing, duplicate check, invoice write — is identical to a scanned check-in.
  const startManualEntry = useCallback(() => {
    clearScanState(false)
    setPhase('review')
  }, [clearScanState])

  // ── Confirm and Send (the only production write) ────────────────────────────
  const suggestedRate = newVehicle ? (preview?.pricing.newVehicleRate ?? 125) : (preview?.pricing.defaultRate ?? 200)
  const price = resolvePrice(priceOverride, suggestedRate)
  const rate = price.ok ? price.rate : null

  const confirm = useCallback(async (decision?: RepeatDecision) => {
    if (submittingRef.current || writeResult) return // no concurrent / repeat submits
    if (!preview?.dealership?.qbCustomerId) { setError('No dealer matches this stock number.'); return }
    // An empty/invalid price blocks the send — the suggested rate is never submitted in its place.
    const redo = !!decision && 'noCharge' in decision
    if (!redo && rate === null) { setPriceErrorShown(true); priceInputRef.current?.focus(); return }
    submittingRef.current = true
    setSubmittingRedo(redo)
    setPhase('submitting'); setError(null)
    try {
      const res = await fetch('/api/dealer-checkin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-QB-Write-Approved': 'true' },
        body: JSON.stringify({
          stockNumber: fields.stockNumber.trim(),
          stockSource: 'manual',
          year: fields.year || null, make: fields.make || null, model: fields.model || null, color: fields.color || null,
          vin: vin ?? null,
          tagColor: newVehicle ? 'white' : 'yellow',
          rate: redo ? 0 : rate,
          ...decision,
          photoUrl: storedUrl, imageHash, rawOcr, ocrValues,
          // Confirmed dealer = source of truth; OCR dealer sent for the audit trail.
          dealershipId: preview.dealership.id,
          ocrDealershipId: ocrDealer?.id ?? null,
          ocrDealershipName: ocrDealer?.name ?? null,
          clientRequestId: clientRequestIdRef.current, // idempotency key for this scan
          urgent,
          scanDurationMs: Date.now() - startedAt.current,
        }),
      })
      const result = await res.json()
      if (result.ok && result.serviceOrderId) {
        setWriteResult({
          outcome: result.outcome, invoiceNumber: result.invoice?.number ?? null,
          action: result.invoice?.action, serviceOrderId: result.serviceOrderId,
        })
        setPhase('done'); return
      }
      if (result.outcome === 'duplicate') {
        const duplicate = result.duplicate ?? { kind: 'busy', reason: result.error || 'A check-in is already in progress. Check the Work Board first.' }
        setPreview((p) => (p ? { ...p, duplicate } : p))
        setPhase('review'); return
      }
      setError(result.error || `Could not complete (${result.outcome}). Try again.`)
      setPhase('review')
    } catch {
      setError('Could not confirm the result. Check the Work Board before retrying this scan.')
      setPhase('review')
    } finally {
      submittingRef.current = false
    }
  }, [preview, fields, vin, newVehicle, rate, storedUrl, imageHash, rawOcr, ocrValues, ocrDealer, writeResult, urgent])

  // Smart Check-In hand-off: if the intake stashed a pre-scanned dealer tag, resume STRAIGHT into the
  // review (seed image + OCR fields + dealer preview) WITHOUT re-running OCR. Reuses the exact same
  // review + confirm → checkInDealerVehicle path. Additive; the normal camera/upload flow is untouched.
  const resumedRef = useRef(false)
  useEffect(() => {
    if (resumedRef.current) return
    resumedRef.current = true
    let raw: string | null = null
    try { raw = sessionStorage.getItem('ps_intake_dealer') } catch { return }
    if (!raw) return
    try { sessionStorage.removeItem('ps_intake_dealer') } catch { /* ignore */ }
    let d: { photoUrl?: string | null; imageHash?: string | null; rawOcr?: unknown; stockNumber?: string; year?: string; make?: string; model?: string; color?: string }
    try { d = JSON.parse(raw) } catch { return }
    const requestId = clientRequestIdRef.current
    void Promise.resolve().then(async () => {
      if (clientRequestIdRef.current !== requestId) return
      if (d.photoUrl) { setImageUrl(d.photoUrl); setStoredUrl(d.photoUrl) }
      setImageHash(d.imageHash ?? null)
      setRawOcr(d.rawOcr ?? null)
      const ocr = { stockNumber: d.stockNumber ?? '', year: d.year ?? '', make: d.make ?? '', model: d.model ?? '', color: d.color ?? '' }
      setOcrValues(ocr)
      setFields(ocr)
      setPhase('processing')
      const p = await runPreview(ocr.stockNumber, false)
      if (clientRequestIdRef.current !== requestId) return
      setOcrDealer(p?.dealership ?? null)
      setPhase('review')
    })
  }, [runPreview])

  const dealerOk = Boolean(preview?.dealership?.qbCustomerId)
  // The dropdown value: the operator's explicit choice, else the resolved dealer.
  const optionIdForName = (name?: string | null) => (name ? dealers.find((d) => d.name === name)?.dealershipId ?? '' : '')
  const currentDealerId = selectedDealerId ?? optionIdForName(preview?.dealership?.name)
  // A dealer with no prefix (BMW) uses the last 8 of the VIN as its stock number — valid as entered.
  const currentDealer = dealers.find((d) => d.dealershipId === currentDealerId)
  const stockValid = STOCK_RE.test(fields.stockNumber.trim())
    || (!!currentDealer && !currentDealer.stockPrefix && VIN_SUFFIX_STOCK_RE.test(fields.stockNumber.trim()))
  const ready = dealerOk && !resolving && !previewFailed && !!fields.stockNumber.trim() && (stockValid || overrideFormat)
  const canSend = ready && !preview?.duplicate
  const repeat = preview?.duplicate && (!preview.duplicate.kind || preview.duplicate.kind === 'repeat')

  // ── UI ──────────────────────────────────────────────────────────────────────
  return (
    <main className="min-h-screen bg-black text-white flex flex-col">
      <NavHeader back={backTarget} title="Dealer Check-In" right={phase !== 'entry' && phase !== 'submitting' ? (
        <button onClick={reset} className="text-gray-400 border border-gray-700 rounded-full px-3 py-1 active:bg-gray-800">Start Over</button>
      ) : undefined} />

      {/* Entry: Take Photo (specialized in-app portrait-guide camera, unchanged)
          / Upload Photo (shared PhotoInput). normalize={false} keeps the exact
          bytes so OCR, Blob storage, and the image hash are identical. Both feed
          the same processImage → OCR → editable review → approval pipeline. */}
      {phase === 'entry' && (
        <div className="flex-1 flex flex-col justify-center gap-4 px-6 pb-10">
          <p className="text-center text-gray-400 mb-2">Scan a dealer tag</p>
          {error && <p className="text-amber-400 text-center text-sm">{error}</p>}
          <button onClick={() => { setCamFailed(false); setPhase('camera') }} className="w-full h-20 rounded-2xl bg-white text-black text-xl font-bold">
            📷 Take Photo
          </button>
          <PhotoInput uploadOnly normalize={false} uploadLabel="⬆︎ Upload Photo" onCapture={(f) => processImage(f)} />
          <div className="flex items-center gap-3 my-1">
            <div className="h-px flex-1 bg-gray-800" /><span className="text-gray-600 text-xs uppercase tracking-widest">or</span><div className="h-px flex-1 bg-gray-800" />
          </div>
          <button onClick={startManualEntry} className="w-full h-16 rounded-2xl border border-gray-700 text-gray-200 text-lg font-semibold active:bg-gray-800">
            ⌨︎ Enter Manually <span className="text-gray-500 text-sm font-normal">(no key tag)</span>
          </button>
        </div>
      )}

      {/* Camera capture */}
      {phase === 'camera' && (
        <div className="relative flex-1 flex flex-col">
          <div className="relative flex-1 bg-gray-950 overflow-hidden">
            <video ref={videoRef} playsInline muted className="absolute inset-0 w-full h-full object-cover" />
            <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
              <div className="w-3/5 max-w-[15rem] aspect-[3/5] max-h-[80%] border-4 border-white/80 rounded-2xl shadow-[0_0_0_9999px_rgba(0,0,0,0.45)]" />
            </div>
            {!camReady && !camFailed && <div className="absolute inset-0 flex items-center justify-center text-gray-400">Opening camera…</div>}
            {camFailed && <div className="absolute inset-0 flex items-center justify-center text-center px-8 text-gray-300">Camera unavailable. Use Upload Photo instead.</div>}
          </div>
          <div className="p-4 space-y-3 shrink-0">
            <p className="text-center text-gray-400 text-sm">Frame the tag vertically in the box</p>
            <button onClick={onCapture} disabled={!camReady} className="w-full h-16 rounded-2xl bg-white text-black text-xl font-bold disabled:opacity-40">Capture Tag</button>
            <button onClick={() => { stopCamera(); setPhase('entry') }} className="w-full h-12 rounded-2xl border border-gray-700 text-gray-300">Cancel</button>
          </div>
        </div>
      )}

      {phase === 'processing' && (
        <div className="flex-1 flex flex-col items-center justify-center">
          {/* Two distinct waits: reading the tag, then the stock-history check. The key restarts
              the elapsed count when one hands over to the other. */}
          {resolving
            ? <CheckInProgress key="history" label="Checking stock history…" />
            : <CheckInProgress key="tag" label="Reading tag…" />}
        </div>
      )}

      {/* Review — clean, fully editable */}
      {phase === 'review' && (
        <div className="flex-1 flex flex-col px-5 pt-1 pb-5 overflow-y-auto">
          {/* Local object URL stays visible through all editing. If it ever fails,
              fall back to the stored Blob URL. eslint-disable-next-line @next/next/no-img-element */}
          {(imageUrl || storedUrl) && (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={imageUrl ?? storedUrl ?? ''}
              alt="Dealer tag"
              onError={(e) => { if (storedUrl && e.currentTarget.src !== storedUrl) e.currentTarget.src = storedUrl }}
              className="w-full max-h-56 object-contain rounded-2xl bg-gray-900 border border-gray-800 mb-4"
            />
          )}

          {preview?.duplicate && (
            <div role="alert" className="mb-3 rounded-2xl border border-amber-600 bg-amber-950/40 p-4 break-words">
              <h2 className="text-amber-300 text-lg font-bold">{repeat ? 'Stock number seen before' : 'Check the Work Board'}</h2>
              <p className="text-amber-100 mt-1">{preview.duplicate.reason}</p>
              {!repeat && (preview.duplicate.existingOrderId ? (
                <button type="button" className="mt-2 min-h-12 underline" onClick={() => router.push(`/orders/${preview.duplicate!.existingOrderId}`)}>
                  Open existing job
                </button>
              ) : (
                <button type="button" className="mt-2 min-h-12 underline" onClick={() => void runPreview(fields.stockNumber, newVehicle, selectedDealerId)}>
                  Check stock again
                </button>
              ))}
            </div>
          )}

          <div className="rounded-2xl bg-gray-900 border border-gray-800 divide-y divide-gray-800">
            <div className="px-4 py-3">
              <div className="flex items-center justify-between">
                <p className="text-gray-500 text-xs uppercase tracking-widest">Dealer</p>
                <span className="text-gray-600 text-xs">{selectedDealerId ? 'changed' : ''}</span>
              </div>
              <select
                aria-label="Dealer"
                value={currentDealerId}
                onChange={(e) => onDealerChange(e.target.value)}
                className={`mt-0.5 -ml-0.5 w-full bg-transparent outline-none text-lg font-semibold appearance-none ${dealerOk || resolving ? 'text-white' : 'text-amber-400'}`}
              >
                <option value="" disabled className="bg-gray-900 text-gray-400">
                  {resolving ? 'Looking up dealer…' : preview?.dealership?.name ?? 'Select dealer'}
                </option>
                {dealers.map((d) => (
                  <option key={d.dealershipId} value={d.dealershipId} className="bg-gray-900 text-white">{d.name}</option>
                ))}
                {canManageDealers && (
                  <option value={ADD_DEALER} className="bg-gray-900 text-blue-300">+ Add New Dealer</option>
                )}
              </select>
            </div>
            {addingDealer && (
              <div className="p-3">
                <AddDealerForm
                  onCancel={() => setAddingDealer(false)}
                  onAdded={(d) => {
                    setAddingDealer(false)
                    void loadDealers().then(() => onDealerChange(d.id))
                  }}
                />
              </div>
            )}
            <EditRow label="Stock Number" value={fields.stockNumber} onChange={onStockChange} autoCapitalize="characters" mono
                     warn={!stockValid && fields.stockNumber.length > 0 && !overrideFormat} />
            {/* Directly under the stock number so it stays in view on a phone with the keyboard
                open. One indicator per check; a new stock or dealer restarts the count. */}
            {resolving && (
              <div className="px-4 py-3 bg-black/40">
                <CheckInProgress compact label="Checking stock history…"
                  key={`${fields.stockNumber.trim()}|${selectedDealerId ?? ''}`} />
              </div>
            )}
            <div className="grid grid-cols-2 divide-x divide-gray-800">
              <EditRow label="Year" value={fields.year} onChange={(v) => setFields((f) => ({ ...f, year: v }))} inputMode="numeric" />
              <EditRow label="Make" value={fields.make} onChange={(v) => setFields((f) => ({ ...f, make: v }))} />
            </div>
            <div className="grid grid-cols-2 divide-x divide-gray-800">
              <EditRow label="Model" value={fields.model} onChange={(v) => setFields((f) => ({ ...f, model: v }))} />
              <EditRow label="Color" value={fields.color} onChange={(v) => setFields((f) => ({ ...f, color: v }))} />
            </div>
            <Row label="Service"><span className="text-lg">Complete Detail</span></Row>
            <EditRow label="Price ($)" value={priceFieldValue(priceOverride, suggestedRate)}
                     onChange={(v) => setPriceOverride(sanitizePriceText(v))} inputMode="decimal"
                     onBlur={() => setPriceErrorShown(true)} inputRef={priceInputRef}
                     error={priceErrorShown && !price.ok ? price.error : undefined} />
          </div>

          {previewFailed && (
            <div role="alert" className="mt-3 rounded-xl border border-red-600 p-3">
              <p>Could not check stock history. Billing is paused.</p>
              <button type="button" className="mt-2 min-h-12 w-full rounded-xl bg-white text-black font-semibold"
                onClick={() => void runPreview(fields.stockNumber, newVehicle, selectedDealerId)}>Retry stock check</button>
            </div>
          )}
          {dealerOk && preview && (
            <p className="text-gray-300 text-sm mt-3">
              {preview.invoiceTarget.action === 'append'
                ? `Billing adds to open invoice #${preview.invoiceTarget.invoiceNumber}`
                : 'Billing starts a new invoice'}
            </p>
          )}

          {/* Urgency — dealer needs it back ASAP. Visual + Work Board priority only; no pricing impact. */}
          <button type="button" onClick={() => setUrgent((u) => !u)}
            className={`mt-3 w-full h-14 rounded-2xl border-2 text-lg font-semibold ${urgent ? 'border-amber-500 bg-amber-500/15 text-amber-300' : 'border-gray-700 text-gray-300'}`}>
            {urgent ? '✓ Urgent' : 'Mark Urgent'}
          </button>

          {!stockValid && fields.stockNumber.length > 0 && !overrideFormat && (
            <button onClick={() => setOverrideFormat(true)} className="mt-3 w-full h-12 rounded-2xl border border-amber-600 text-amber-300 text-sm font-semibold">
              Stock number format looks unusual — tap to use anyway
            </button>
          )}

          {!dealerOk && fields.stockNumber.length > 0 && !resolving && !previewFailed && (
            <p className="mt-3 text-amber-400 text-center text-sm">Select the dealership above or check the stock number.</p>
          )}

          {error && <p role="alert" className="mt-3 text-red-300 text-center">{error}</p>}

          <div className="mt-auto pt-5 space-y-3">
            {canSend && (
              <button onClick={() => confirm()} className="w-full h-16 rounded-2xl bg-green-600 active:bg-green-700 text-white text-xl font-bold">
                Confirm and Send to QuickBooks
              </button>
            )}
            {ready && repeat && preview?.dealership && (
              <RepeatApproval key={JSON.stringify([fields, preview.dealership.id, rate])}
                stock={fields.stockNumber.trim()} dealer={preview.dealership.name} rate={rate} onDecide={confirm} />
            )}
            <button onClick={reset} className="w-full h-14 rounded-2xl border border-gray-700 text-gray-300 text-lg font-semibold">
              {preview?.duplicate ? 'Cancel duplicate scan' : 'Start Over'}
            </button>
          </div>
        </div>
      )}

      {phase === 'submitting' && (
        <div className="flex-1 flex flex-col items-center justify-center">
          <CheckInProgress label={submittingRedo ? 'Adding redo to Work Board…' : 'Checking stock and saving…'} />
        </div>
      )}

      {phase === 'done' && writeResult && (
        <div className="flex-1 flex flex-col items-center justify-center gap-4 px-6 text-center">
          {writeResult.outcome === 'no_charge' ? (
            <>
              <p className="text-2xl font-bold">No-charge redo added</p>
              <p className="text-gray-300 max-w-sm">The vehicle is on the Work Board. No invoice was created or queued.</p>
            </>
          ) : writeResult.outcome === 'queued' ? (
            <>
              <div className="text-5xl">⚠️</div>
              <p className="text-2xl font-bold text-amber-300">Queued — not in QuickBooks yet</p>
              <p className="text-gray-400 max-w-sm">The vehicle is on the Work Board. Check the invoice status before trying again.</p>
            </>
          ) : (
            <>
              <div className="text-5xl text-green-400">✓</div>
              <p className="text-2xl font-bold">Invoice {writeResult.action === 'appended' ? 'updated' : 'created'}</p>
              <p className="text-gray-300 max-w-sm">
                {writeResult.invoiceNumber
                  ? <>QuickBooks invoice <span className="font-bold text-white">#{writeResult.invoiceNumber}</span> — added to Work Board.</>
                  : <span className="text-amber-300">Written to QuickBooks, but no invoice number was returned — please verify in QuickBooks.</span>}
              </p>
            </>
          )}
          <button onClick={() => router.push(`/work-board?new=${writeResult.serviceOrderId}`)} className="mt-4 w-full max-w-xs h-14 rounded-2xl bg-white text-black text-lg font-bold">
            View Work Board
          </button>
          <button onClick={reset} className="w-full max-w-xs h-12 rounded-2xl border border-gray-700 text-gray-300">Scan another</button>
        </div>
      )}
    </main>
  )
}

function Row({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="px-4 py-3">
      <div className="flex items-center justify-between">
        <p className="text-gray-500 text-xs uppercase tracking-widest">{label}</p>
        {hint && <span className="text-gray-600 text-xs">{hint}</span>}
      </div>
      <div className="mt-0.5">{children}</div>
    </div>
  )
}

function EditRow({
  label, value, onChange, inputMode, autoCapitalize, mono, warn, onBlur, inputRef, error,
}: {
  label: string
  value: string
  onChange: (v: string) => void
  inputMode?: 'numeric' | 'decimal' | 'text'
  autoCapitalize?: string
  mono?: boolean
  warn?: boolean
  onBlur?: () => void
  inputRef?: React.Ref<HTMLInputElement>
  error?: string
}) {
  return (
    <div className="px-4 py-3">
      <p className="text-gray-500 text-xs uppercase tracking-widest">{label}</p>
      <input
        value={value}
        ref={inputRef}
        aria-label={label}
        aria-invalid={error ? true : undefined}
        onChange={(e) => onChange(e.target.value)}
        onBlur={onBlur}
        inputMode={inputMode}
        autoCapitalize={autoCapitalize}
        autoCorrect="off"
        spellCheck={false}
        placeholder="—"
        className={`mt-0.5 w-full bg-transparent outline-none text-lg ${mono ? 'font-mono' : ''} ${warn ? 'text-amber-400' : 'text-white'} placeholder:text-gray-700`}
      />
      {error && <p role="alert" className="mt-1 text-sm text-red-400">{error}</p>}
    </div>
  )
}
