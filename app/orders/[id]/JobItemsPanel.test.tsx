/**
 * Job screen — Services / Parts / Expenses at rest (2026-11 simplification).
 *   • ONE compact "+ Add" beside Services; no "+ Add Service", no per-service "+ Add part" link, no "+ Add a part".
 *   • Parts attached to a service sit under it; a separate Parts section exists only when the Job has whole-job parts.
 *   • The PartsTech import is not on the screen (it lives inside the add-part form).
 *   • Expenses is one collapsed row: label, the recorded total (managers), chevron — details stay hidden until opened.
 * Rendered server-side (no DOM): the menu, the part form, focus and submission are exercised in the browser.
 */
import { describe, it, expect, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'

vi.mock('@/apps/expenses/job-actions', () => ({
  loadJobExpensesAction: async () => ({ ok: true, data: null }), listLinkableReceiptsAction: async () => ({ ok: true, receipts: [] }),
  linkReceiptAction: async () => ({ ok: true }), changeAllocationAction: async () => ({ ok: true }), removeAllocationAction: async () => ({ ok: true }),
}))
vi.mock('@/apps/expenses/ui/JobPicker', () => ({ default: () => null }))

import JobItemsPanel, { type JobItemsPanelProps } from './JobItemsPanel'
import JobExpenses from './JobExpenses'
import { AddPartDialog } from './AddToJob'
import type { EstimateViewData, PartView, ServiceView } from './estimate/save-feedback'

const svc = (id: string, title: string, cents: number): ServiceView => ({ id, title, declined: false, priceCents: cents, lineCents: cents } as unknown as ServiceView)
const part = (id: string, description: string, laborServiceId: string | null): PartView => ({
  id, description, quantity: 1, lineCents: 2500, sellPriceCents: 2500, unitCostCents: null, partNumber: null,
  laborStatus: laborServiceId ? 'included' : 'none', laborServiceId,
} as unknown as PartView)
const view = (services: ServiceView[], parts: PartView[]): EstimateViewData => ({ exists: true, flat: false, workTotalCents: 0, services, parts, incomplete: false, referenceCents: null } as unknown as EstimateViewData)

const noop = () => {}
const panel = (over: Partial<JobItemsPanelProps>) => renderToStaticMarkup(
  <JobItemsPanel orderId="o1" view={null} textServices={[]} manager canEdit partsVisible busy={false}
    onAddService={noop} onAddExpense={noop} onOpenService={noop} onOpenPart={noop}
    onRemoveServiceWithParts={async () => true} onRemoveTextService={async () => true} onChanged={noop}
    importPanel={<div>IMPORT-PANEL</div>} {...over} />,
)
const SERVICES = [svc('s1', 'Interior Detail', 20000), svc('s2', 'Replace Carpet', 30000), svc('s3', 'Interior Detail', 20000)]

describe('Job screen — one "+ Add", nothing repeated', () => {
  it('shows exactly one add control, labelled "+ Add", that opens a dialog', () => {
    const html = panel({ view: view(SERVICES, []) })
    const adds = html.match(/<button[^>]*>\+ Add[^<]*<\/button>/g) ?? []
    expect(adds).toHaveLength(1)
    expect(adds[0]).toMatch(/>\+ Add<\/button>$/)
    expect(adds[0]).toMatch(/aria-haspopup="dialog"/)
    expect(adds[0]).toMatch(/data-add-service/)   // still the focus landing spot after a removal
  })

  it('has no "+ Add Service", no per-service "+ Add part" link and no "+ Add a part" button', () => {
    for (const html of [panel({ view: view(SERVICES, []) }), panel({ view: null, textServices: ['Tint', 'Wax'] }), panel({ view: view(SERVICES, [part('p1', 'Carpet', 's2'), part('p2', 'Towels', null)]) })]) {
      expect(html).not.toContain('Add Service')
      expect(html).not.toContain('Add part to this service')
      expect(html).not.toContain('Add a part')
      expect(html).not.toContain('PartsTech')
      expect(html).not.toContain('IMPORT-PANEL')
      expect(html).not.toContain('<form')
    }
  })

  it('no Parts section when the Job has no whole-job parts — even with parts attached to services', () => {
    expect(panel({ view: view(SERVICES, []) })).not.toContain('job-parts-heading')
    const html = panel({ view: view(SERVICES, [part('p1', 'Replacement carpet', 's2')]) })
    expect(html).not.toContain('job-parts-heading')
    expect(html).toContain('aria-label="Parts for Replace Carpet"')
    expect(html).toContain('Replacement carpet')
  })

  it('a part attached to one of two same-named services is listed under THAT service only', () => {
    const html = panel({ view: view(SERVICES, [part('p9', 'Seat clips', 's3')]) })
    const rows = html.split('<li data-service="').slice(1)
    const of = (id: string) => rows.find((r) => r.startsWith(`${id}"`)) ?? ''
    expect(of('s3')).toContain('Seat clips')
    expect(of('s1')).not.toContain('Seat clips')
  })

  it('whole-job parts get a Parts section with its count', () => {
    const html = panel({ view: view(SERVICES, [part('p1', 'Carpet', 's2'), part('p2', 'Shop towels', null)]) })
    expect(html).toContain('job-parts-heading')
    expect(html).toMatch(/Parts<span[^>]*> · 1<\/span>/)
    expect(html).toContain('Shop towels')
  })

  it('a viewer without Parts access sees no parts and still gets the one "+ Add"', () => {
    const html = panel({ partsVisible: false, view: view(SERVICES, [part('p1', 'Floor liner', 's2'), part('p2', 'Shop towels', null)]) })
    expect(html).not.toContain('Shop towels')
    expect(html).not.toContain('Floor liner')       // the part attached to Replace Carpet is hidden too
    expect(html).not.toContain('aria-label="Parts for')
    expect(html).not.toContain('job-parts-heading')
    expect(html.match(/>\+ Add<\/button>/g)).toHaveLength(1)
  })

  it('a removed (cancelled) Job disables "+ Add"', () => {
    expect(panel({ cancelled: true, view: view(SERVICES, []) })).toMatch(/<button[^>]*disabled=""[^>]*>\+ Add<\/button>/)
  })

  it('service names and prices keep one row each (name button + price), with no control between them', () => {
    const html = panel({ view: view([svc('s1', 'Interior Detail', 20000)], []) })
    const row = html.split('<li data-service="s1"')[1].split('</li>')[0]
    expect(row.match(/<button/g)).toHaveLength(1)   // the tap-to-edit name only
    expect(row).toContain('Edit Interior Detail')
  })
})

describe('Expenses — one collapsed row', () => {
  it('renders a single toggle (collapsed) and keeps the details hidden', () => {
    const html = renderToStaticMarkup(<JobExpenses orderId="o1" manager={false} />)
    const toggle = html.match(/<button[^>]*data-job-expenses-toggle[^>]*>/)?.[0] ?? ''
    expect(toggle).toMatch(/aria-expanded="false"/)
    const controls = toggle.match(/aria-controls="([^"]+)"/)?.[1]
    expect(controls).toBeTruthy()
    expect(html).toMatch(new RegExp(`<div id="${controls}"[^>]*hidden=""`))
    expect(html).toContain('>Expenses<')
  })

  it('the existing add-receipt action is still inside the section (not removed), for an open Job only', () => {
    expect(renderToStaticMarkup(<JobExpenses orderId="o1" manager={false} />)).toContain('href="/expenses?job=o1"')
    expect(renderToStaticMarkup(<JobExpenses orderId="o1" manager={false} cancelled />)).not.toContain('/expenses?job=')
  })
})

describe('Add part form — what blocks it and what never does (markup; behavior is exercised in the browser)', () => {
  const OPTIONS = [{ key: 'job', label: 'Whole job' }, { key: 'svc:s1', label: 'Interior Detail' }]
  const form = (over: Partial<Parameters<typeof AddPartDialog>[0]>) => renderToStaticMarkup(
    <AddPartDialog manager busy={false} error={null} options={OPTIONS} initialAssign="job" importHost={null} onOpenImport={noop} onSubmit={noop} onCancel={noop} {...over} />,
  )
  /** The button's own markup — and a failure, not an empty string, when the button is not there at all. */
  const button = (html: string, label: string) => {
    const found = html.match(new RegExp(`<button[^>]*>${label}</button>`))?.[0]
    if (!found) throw new Error(`no "${label}" button in the form`)
    return found
  }
  const fieldsDisabled = (html: string) => (html.match(/<(input|select)[^>]*disabled=""/g) ?? []).length

  it('labels the four fields and distinguishes the customer charge from our internal cost', () => {
    const html = form({})
    for (const label of ['Part name', 'Assign to', 'Quantity', 'Customer price']) expect(html).toContain(`>${label}</span>`)
    expect(html).toContain('charged to the customer')
    expect(html).toContain('Never shown to the customer or added to the invoice')
    expect(form({ manager: false })).not.toContain('Our cost')
    expect(fieldsDisabled(html)).toBe(0)
  })

  it('a removed Job disables every field and the submit — but Cancel stays usable (the dialog can always be closed)', () => {
    const html = form({ jobRemoved: true })
    expect(html).toContain('This job was removed')
    expect(fieldsDisabled(html)).toBe(6)
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""/)
    expect(html).not.toContain('Saving…')
    expect(button(html, 'Cancel')).not.toMatch(/disabled=""/)
  })

  it('only a save actually in flight disables Cancel', () => {
    expect(button(form({ busy: true }), 'Cancel')).toMatch(/disabled=""/)
    expect(button(form({ unconfirmed: true }), 'Cancel')).not.toMatch(/disabled=""/)
  })

  it('after an unconfirmed send nothing is frozen: the fields stay editable, the button offers the safe retry, and the user is not told to start over', () => {
    const html = form({ unconfirmed: true })
    expect(fieldsDisabled(html)).toBe(0)
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*>Try again<\/button>/)
    expect(button(html, 'Import PartsTech screenshot')).not.toMatch(/disabled=""/)
    expect(html).toContain('it will not be added twice')
    expect(html).not.toMatch(/cancel and add|start over/i)
  })

  it('a refusal (nothing saved) shows its reason and leaves an ordinary, fully editable form', () => {
    const html = form({ error: 'That service is no longer on this job. Refresh to see the current list.' })
    expect(html).toContain('no longer on this job')
    expect(fieldsDisabled(html)).toBe(0)
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*>Add part<\/button>/)
    expect(html).not.toContain('will not be added twice')
  })
})

describe('Job screen — a manager types a service price in its row', () => {
  const unpriced = (id: string, title: string): ServiceView => ({ ...svc(id, title, 0), priceCents: null })
  const JOB = [svc('w', 'Exterior Wash', 5000), unpriced('i', 'Interior Detail'), unpriced('x', 'Wax')]
  const save = async () => ({ ok: true as const })
  const boxes = (html: string) => html.match(/<input[^>]*data-service-price[^>]*>/g) ?? []

  it('every service has a dollar box: the saved amount, or empty for an unpriced one — and no "Add price" text', () => {
    const html = panel({ view: view(JOB, []), onSavePrice: save })
    const b = boxes(html)
    expect(b).toHaveLength(3)
    expect(b[0]).toMatch(/aria-label="Price for Exterior Wash"/)
    expect(b[0]).toMatch(/value="50.00"/)
    expect(b[1]).toMatch(/aria-label="Price for Interior Detail"/)
    expect(b[1]).toMatch(/value=""/)
    expect(b[2]).toMatch(/aria-label="Price for Wax"/)
    expect(html).not.toContain('Add price')
    for (const x of b) { expect(x).toMatch(/inputMode="decimal"|inputmode="decimal"/); expect(x).not.toMatch(/disabled/) }
  })

  it('the box is not inside the button that opens the editor (tapping it stays on the Job)', () => {
    const html = panel({ view: view(JOB, []), onSavePrice: save })
    for (const button of html.match(/<button[\s\S]*?<\/button>/g) ?? []) expect(button).not.toContain('data-service-price')
    expect(html).toMatch(/aria-label="Edit Interior Detail"/)   // the name still opens the editor
  })

  it('same permissions as the editor: no box for an employee, on a removed Job, or under a flat Work Total', () => {
    const employee = panel({ view: view(JOB, []), manager: false, canEdit: false, onSavePrice: save })
    expect(boxes(employee)).toHaveLength(0)
    expect(employee).toContain('$50.00')
    expect(employee).toContain('Not priced')
    expect(boxes(panel({ view: view(JOB, []), canEdit: false, cancelled: true, onSavePrice: save }))).toHaveLength(0)
    const flat = panel({ view: { ...view(JOB, []), flat: true }, onSavePrice: save })
    expect(boxes(flat)).toHaveLength(0)
    expect(flat).toContain('In flat total')
  })
})

describe('Job screen — Installation Labor with attached parts is a collapsed disclosure', () => {
  const labor = (id: string, title: string, cents: number): ServiceView => ({ ...svc(id, title, cents), role: 'installation' })
  const LABOR = [labor('lab', 'Installation Labor', 45000), svc('mini', 'Mini Detail', 9900), svc('carpet', 'Replace Carpet', 30000)]
  const PARTS = [part('p1', 'NGK spark plugs', 'lab'), part('p2', 'Ignition coil', 'lab'), part('p3', 'Shop towels', null), part('p4', 'Carpet kit', 'carpet')]
  const save = async () => ({ ok: true as const })
  const row = (html: string, id: string) => html.split(`<li data-service="${id}"`)[1].split('<li data-service="')[0]

  it('starts collapsed: chevron + name are one toggle (aria-expanded=false) that controls the hidden, still-mounted list', () => {
    const lab = row(panel({ view: view(LABOR, PARTS), onSavePrice: save }), 'lab')
    const toggle = lab.match(/<button[^>]*data-parts-toggle="lab"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? ''
    expect(toggle).toMatch(/aria-expanded="false"/)
    expect(toggle).toContain('<svg')
    expect(toggle).toContain('Installation Labor')
    const controls = toggle.match(/aria-controls="([^"]+)"/)?.[1]
    expect(lab).toMatch(new RegExp(`<ul id="${controls}" hidden=""[^>]*aria-label="Parts for Installation Labor"`))
    expect(lab).toContain('NGK spark plugs')   // every line item is kept, just not shown
    expect(lab).toContain('Ignition coil')
  })

  it('is recognised by its catalog role, not its title — a renamed line still collapses, a same-named custom line does not', () => {
    const renamed = panel({ view: view([labor('lab', 'Tune-up labor', 45000)], [part('p1', 'NGK spark plugs', 'lab')]) })
    expect(renamed).toMatch(/data-parts-toggle="lab"/)
    expect(renamed).toContain('aria-label="Edit Tune-up labor"')
    const lookalike = panel({ view: view([svc('x', 'Installation Labor', 45000)], [part('p1', 'NGK spark plugs', 'x')]) })
    expect(lookalike).not.toContain('data-parts-toggle')
  })

  it('a pencil beside the label opens the editor: its own labelled button, outside the toggle, only with edit access', () => {
    const lab = row(panel({ view: view(LABOR, PARTS), onSavePrice: save }), 'lab')
    const pencil = lab.match(/<button[^>]*data-edit-service="lab"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? ''
    expect(pencil).toMatch(/aria-label="Edit Installation Labor"/)
    expect(pencil).toContain('<svg')
    expect(lab.match(/<button[^>]*data-parts-toggle[\s\S]*?<\/button>/)?.[0]).not.toContain('data-edit-service')
    const employee = row(panel({ view: view(LABOR, PARTS), manager: false, canEdit: false }), 'lab')
    expect(employee).toMatch(/data-parts-toggle="lab"/)        // still collapsible to look at
    expect(employee).not.toContain('data-edit-service')
    expect(employee).not.toContain('Edit Installation Labor')
  })

  it('the price box stays in the row, outside the toggle and the pencil, while collapsed', () => {
    const lab = row(panel({ view: view(LABOR, PARTS), onSavePrice: save }), 'lab')
    const box = lab.match(/<input[^>]*data-service-price="lab"[^>]*>/)?.[0] ?? ''
    expect(box).toMatch(/value="450.00"/)
    expect(box).not.toMatch(/disabled/)
    for (const b of lab.match(/<button[\s\S]*?<\/button>/g) ?? []) expect(b).not.toContain('data-service-price')
  })

  it('other services are unchanged — without parts, and WITH parts: name opens the editor, parts always shown, red Remove', () => {
    const html = panel({ view: view(LABOR, PARTS), onSavePrice: save })
    expect(html.match(/data-parts-toggle/g)).toHaveLength(1)
    expect(html.match(/data-edit-service/g)).toHaveLength(1)
    const mini = row(html, 'mini')
    expect(mini).not.toContain('aria-expanded')
    expect(mini).toContain('aria-label="Edit Mini Detail"')
    const carpet = row(html, 'carpet')
    expect(carpet).not.toContain('aria-expanded')
    expect(carpet).toMatch(/<button[^>]*aria-label="Edit Replace Carpet"[^>]*>Replace Carpet<\/button>/)
    expect(carpet).toMatch(/<ul id="[^"]+" aria-label="Parts for Replace Carpet"/)   // not hidden
    expect(carpet).toMatch(/<button[^>]*aria-label="Remove Carpet kit"[^>]*>Remove<\/button>/)
    // a viewer who can't see parts gets no empty disclosure
    expect(panel({ partsVisible: false, view: view(LABOR, PARTS) })).not.toContain('data-parts-toggle')
  })

  it('Installation Labor parts remove with a labelled × (no "Remove" text); whole-job parts keep their Remove link', () => {
    const html = panel({ view: view(LABOR, PARTS), onSavePrice: save })
    const lab = row(html, 'lab').split('</ul>')[0]
    const remove = lab.match(/<button[^>]*aria-label="Remove NGK spark plugs"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? ''
    expect(remove).toContain('<svg')
    expect(remove).not.toContain('Remove</button>')
    expect(remove).toMatch(/h-11 w-11/)
    expect(lab).toContain('aria-label="Remove Ignition coil"')
    expect(html).toMatch(/<button[^>]*aria-label="Remove Shop towels"[^>]*>Remove<\/button>/)
  })

  it('no hover-revealed Remove on the row: the editor (pencil) carries the mouse/keyboard removal, as on every service', () => {
    expect(panel({ view: view(LABOR, PARTS), onSavePrice: save })).not.toContain('data-remove-service-button')
  })
})
