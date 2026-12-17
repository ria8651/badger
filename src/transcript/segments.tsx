import { For, Show, createEffect, createMemo, createSignal, on, onCleanup, untrack, type Accessor, type JSX } from 'solid-js'
import { revealingId } from '../components/ToolCard.tsx'
import { DRAW_EVENT, scrollAnchors } from '../stickyScroll.ts'
import type { Row } from './model.ts'

/*
 * A long chat drawn a compaction at a time. Everything since the last compaction is drawn; what came before each one is
 * a space as tall as it's guessed to be, so the scrollbar still spans the whole chat, and is drawn once it scrolls
 * near, or something in it is revealed (a search's match, a comment's reply, a tool call gone to). Scrolled far away
 * again, it's a space again, as tall as it was drawn. A chat compacted ten times has ten times the rows of what's since,
 * and drawing them all made opening it, and every resize, slow.
 *
 * The chat's scroller has no scroll anchoring (Chat.tsx), and WebKit has none anyway, so this keeps what's on screen
 * still itself as segments above it are drawn, let go and grow.
 */

/** How far beyond the screen a segment starts being drawn, so it's there before it's scrolled to. */
const NEAR_PX = 1500
/** How far beyond the screen a drawn segment has to be to go back to a space: further than NEAR, so one doesn't flicker. */
const FAR_PX = 5000
/** A segment just drawn, e.g. to scroll to something in it, isn't let go before it's had time to be scrolled to. */
const KEEP_MS = 1000

/** A guess at a row's height before it's drawn, from what rows measure in a 728px column. */
function guess(row: Row, width: number): number {
  const scale = 728 / Math.max(width, 280)
  switch (row.kind) {
    case 'text':
      return 16 + row.text.length * 0.35 * scale
    case 'user':
      return 60 + row.text.length * 0.34 * scale
    case 'work':
    case 'tool':
    case 'thinking':
      return 28
    case 'result':
      return 36
    case 'compact':
      return 48
    default:
      return 40
  }
}

/** The nearest element that scrolls what's in it. */
function scrollParent(el: Element): HTMLElement | undefined {
  for (let p = el.parentElement; p; p = p.parentElement) if (/auto|scroll/.test(getComputedStyle(p).overflowY)) return p
}

const sameRows = (a: Row[], b: Row[]) => a.length === b.length && a.every((r, i) => r === b[i])

export function Segments(props: {
  rows: Accessor<Row[]>
  render: (row: Row) => JSX.Element
  /** Whether a row is, or holds, the row with this id: a reply, prompt, thought or tool call, or a subagent's step. */
  holds: (row: Row, id: string) => boolean
  /** After the last segment's rows, in it: what's streaming, working lines. */
  trailing: () => JSX.Element
}) {
  /** Each segment's rows, by its first: the chat's first row, then each compaction. Unchanged ones stay the same array. */
  const segments = createMemo<Map<Row, Row[]>>((prev) => {
    const out = new Map<Row, Row[]>()
    let head: Row | undefined
    let rows: Row[] = []
    for (const r of props.rows()) {
      if (!head || r.kind === 'compact') {
        if (head) out.set(head, rows)
        head = r
        rows = []
      }
      rows.push(r)
    }
    if (head) out.set(head, rows)
    for (const [h, rs] of out) {
      const p = prev?.get(h)
      if (p && sameRows(p, rs)) out.set(h, p)
    }
    return out
  })
  const heads = createMemo(() => [...segments().keys()], [], { equals: sameRows })

  // Keeps what's on screen still as a segment wholly above it changes height afterwards, e.g. an image in it loading.
  // By how much it changed, not where anything is on screen, so a scroll at the same time, the reader's or a jump's,
  // isn't undone. Drawing and letting go keep still themselves (keepingStill).
  const heights = new WeakMap<Element, number>()
  const growth = new ResizeObserver((entries) => {
    const scroller = scrollParent(entries[0].target)
    if (!scroller) return
    const top = scroller.getBoundingClientRect().top
    let moved = 0
    let correction = 0
    const sorted = [...entries].sort((a, b) => (a.target.compareDocumentPosition(b.target) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
    for (const e of sorted) {
      const height = e.borderBoxSize?.[0]?.blockSize ?? (e.target as HTMLElement).offsetHeight
      const was = heights.get(e.target)
      heights.set(e.target, height)
      if (was === undefined || Math.abs(height - was) < 1) continue
      const delta = height - was
      // Where it ended before anything here changed, segments above it included.
      if (e.target.getBoundingClientRect().bottom - moved - delta <= top + 1) correction += delta
      moved += delta
    }
    // Not while a smooth jump's going: writing the scroll would cut it short, and it's going elsewhere anyway.
    if (correction && performance.now() > jumpingUntil) scroller.scrollTop += correction
  })
  onCleanup(() => growth.disconnect())

  const Segment = (p: { head: Row; n: Accessor<number> }) => {
    const rows = createMemo(() => segments().get(p.head) ?? [])
    const holds = (id: string) => rows().some((r) => props.holds(r, id))
    const last = () => p.n() === heads().length - 1
    const [drawn, setDrawn] = createSignal(untrack(last))
    createEffect(() => last() && setDrawn(true))
    // Drawn to be gone to: what goes to it scrolls there after, so nothing's kept still.
    createEffect(
      on(revealingId, (id) => {
        if (id && !drawn() && holds(id)) setDrawn(true)
      }),
    )
    let wrapper!: HTMLDivElement
    const [width, setWidth] = createSignal(728)
    /** Its height as last drawn, for the space it leaves. */
    let measured: number | undefined
    /**
     * Draws it or lets it go with the row at the top of the screen kept where it is. Solid draws as the signal's set,
     * outside an effect, so it's measured either side in one go and nothing, not even a scroll, comes between.
     */
    const keepingStill = (on: boolean) => {
      const scroller = scrollParent(wrapper)
      const row = scroller && topRow(scroller)
      const before = row?.getBoundingClientRect().top
      setDrawn(on)
      if (scroller && row?.isConnected && before !== undefined) {
        const moved = row.getBoundingClientRect().top - before
        if (Math.abs(moved) >= 0.5) scroller.scrollTop += moved
      }
      // Kept still already: the growth observer isn't to correct for it again.
      heights.set(wrapper, wrapper.getBoundingClientRect().height)
    }
    // Let go once far off, unless it's the last, or has what's being typed in or selected.
    createEffect(() => {
      if (!drawn() || last()) return
      const since = performance.now()
      let timer: ReturnType<typeof setTimeout> | undefined
      const root = scrollParent(wrapper)
      const letGo = () => {
        const wait = since + KEEP_MS - performance.now()
        if (wait > 0) return void (timer ??= setTimeout(() => ((timer = undefined), letGo()), wait))
        if (!root || !drawn()) return
        const view = root.getBoundingClientRect()
        const box = wrapper.getBoundingClientRect()
        if (box.bottom > view.top - FAR_PX && box.top < view.bottom + FAR_PX) return
        if (wrapper.contains(document.activeElement)) return
        const sel = getSelection()
        if (sel && !sel.isCollapsed && sel.anchorNode && wrapper.contains(sel.anchorNode)) return
        measured = wrapper.offsetHeight
        keepingStill(false)
      }
      const far = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) || letGo(), { root, rootMargin: `${FAR_PX}px 0px` })
      far.observe(wrapper)
      onCleanup(() => {
        far.disconnect()
        clearTimeout(timer)
      })
    })
    const space = (el: HTMLDivElement) => {
      const entry = { wrapper: () => wrapper, holds }
      undrawn.add(entry)
      let near: IntersectionObserver | undefined
      const frame = requestAnimationFrame(() => {
        near = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && !drawn() && keepingStill(true), {
          root: scrollParent(el),
          rootMargin: `${NEAR_PX}px 0px`,
        })
        near.observe(el)
      })
      onCleanup(() => {
        undrawn.delete(entry)
        cancelAnimationFrame(frame)
        near?.disconnect()
      })
    }
    const guessed = createMemo(() => Math.round(rows().reduce((sum, r) => sum + guess(r, width()), 0)))
    return (
      <div
        ref={(el) => {
          wrapper = el
          // Restoring where it was scrolled to: that places it after.
          el.addEventListener(DRAW_EVENT, () => setDrawn(true))
          growth.observe(el)
          const frame = requestAnimationFrame(() => el.clientWidth && setWidth(el.clientWidth))
          onCleanup(() => {
            growth.unobserve(el)
            cancelAnimationFrame(frame)
          })
        }}
        data-scroll-anchor={String(p.n())}
      >
        <Show when={drawn()} fallback={<div ref={space} data-undrawn style={{ height: `${measured ?? guessed()}px` }} />}>
          <For each={rows()}>{props.render}</For>
          <Show when={last()}>{props.trailing()}</Show>
        </Show>
      </div>
    )
  }

  return <For each={heads()}>{(head, n) => <Segment head={head} n={n} />}</For>
}

/** Until when a smooth scroll to a row may be going, and segments growing above aren't kept still for. */
let jumpingUntil = 0
const SMOOTH_MS = 1000

/** Segments not drawn, with what's in them, for a search to know where a match in one is. */
const undrawn = new Set<{ wrapper: () => HTMLElement; holds: (id: string) => boolean }>()

/** The segment not yet drawn, within `root`, that holds the row with this id. */
export function undrawnHolding(root: Element, id: string): HTMLElement | undefined {
  for (const s of undrawn) if (root.contains(s.wrapper()) && s.holds(id)) return s.wrapper()
}

/** The first row showing at the top of a scroller, in a segment that's drawn: the first below a space will do. */
function topRow(scroller: HTMLElement): Element | undefined {
  const top = scroller.getBoundingClientRect().top
  for (const w of scrollAnchors(scroller)) {
    if (w.getBoundingClientRect().bottom <= top || w.firstElementChild?.hasAttribute('data-undrawn')) continue
    const rows = w.children
    let lo = 0
    let hi = rows.length - 1
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (rows[mid].getBoundingClientRect().bottom > top) hi = mid
      else lo = mid + 1
    }
    return rows[lo] ?? w
  }
}

/**
 * Scrolls to an element: smoothly, unless a segment yet to be drawn is between it and what's on screen, or near enough
 * above it to be drawn as it's reached; drawing one moves the scroll, which would cut a smooth one short.
 */
export function scrollToRow(el: Element, block: ScrollLogicalPosition): void {
  const scroller = scrollParent(el)
  if (!scroller) return el.scrollIntoView({ block })
  const view = scroller.getBoundingClientRect()
  const target = el.getBoundingClientRect()
  const between = [...scroller.querySelectorAll('[data-undrawn]')].some((s) => {
    const r = s.getBoundingClientRect()
    return el.compareDocumentPosition(s) & Node.DOCUMENT_POSITION_FOLLOWING ? r.top < view.bottom : r.bottom > Math.min(view.top, target.top - view.height - NEAR_PX)
  })
  if (!between) jumpingUntil = performance.now() + SMOOTH_MS
  el.scrollIntoView({ block, behavior: between ? 'instant' : 'smooth' })
}
