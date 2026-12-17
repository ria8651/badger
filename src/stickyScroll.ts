import { onCleanup } from 'solid-js'
import { recall, remember, settle } from './scrollMemory.ts'

/** How long after the reader's wheel up, keys or letting go a move up is still theirs: a smooth or momentum scroll. */
const READER_GRACE_MS = 1000
/** How far a press on what's in it has to move before it's selecting past the edge rather than clicking. */
const DRAG_PX = 4
/** Pressing these sends, folds or types rather than scrolls, and what they change shouldn't count as the reader's. */
const CONTROLS = 'button, a, input, textarea, select, label, [contenteditable="true"], [role="button"]'
const SCROLL_KEYS = new Set(['ArrowUp', 'PageUp', 'Home', ' '])
const onControl = (e: Event) => e.target instanceof Element && !!e.target.closest(CONTROLS)
const RELEASES = ['pointerup', 'pointercancel', 'pointermove', 'touchend', 'touchcancel']

/**
 * Sent to a `[data-scroll-anchor]` to have it drawn, if it's drawn only near the screen (src/transcript/segments.tsx).
 * Where it was scrolled to is kept by the anchor it's in, as guessed heights above it would put a pixel elsewhere.
 */
export const DRAW_EVENT = 'badger:draw'
/** A scroller's anchors: not a child chat's, shown in it with anchors of its own. */
export function scrollAnchors(scroller: Element): HTMLElement[] {
  return [...scroller.querySelectorAll<HTMLElement>('[data-scroll-anchor]')].filter((el) => !el.parentElement?.closest('[data-scroll-anchor]'))
}
/** Where it's scrolled to: the top's distance into the first anchor showing, or, with none, from the top. */
type Spot = number | { anchor: string; offset: number }

/**
 * Keeps a scrolling element at the bottom as what's in it grows, until it's scrolled up; reaching the bottom
 * again sticks it back. For a transcript streaming in. Give the element `ref`, `onScroll` and `onWheel`, and
 * call `follow` once what grows is on the page; to scroll it up from code, `unpin` first, as while it's stuck a move
 * up the reader didn't make goes back to the bottom. Given a `key`, where it was scrolled up to is remembered, for
 * `restore`.
 * It follows only while `when` holds: a new chat's folder picker, say, is read from the top.
 */
export function createStickyScroll(key?: string, when: () => boolean = () => true) {
  let scroller!: HTMLElement
  let pinned = true
  let lastTop = 0
  /** When the reader last did something that scrolls, and whether they're still holding on: a drag or a touch. */
  let touchedAt = -Infinity
  let holding = false
  const readerMoved = () => holding || performance.now() - touchedAt < READER_GRACE_MS

  const fromBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight
  const toBottom = () => {
    scroller.scrollTop = scroller.scrollHeight
    lastTop = scroller.scrollTop
  }
  const spot = (): Spot => {
    const top = scroller.getBoundingClientRect().top
    for (const el of scrollAnchors(scroller)) {
      const box = el.getBoundingClientRect()
      if (box.bottom > top) return { anchor: el.dataset.scrollAnchor!, offset: top - box.top }
    }
    return scroller.scrollTop
  }
  const touched = () => (touchedAt = performance.now())
  /** Holds on till the button or finger's let go. WebKit can miss the pointerup after a scrollbar drag, so a move with
   *  no button down lets go too. */
  const hold = () => {
    if (holding) return
    holding = true
    touched()
    const release = (e: Event) => {
      if (e instanceof PointerEvent && e.type === 'pointermove' && e.buttons) return
      holding = false
      touched()
      for (const type of RELEASES) removeEventListener(type, release)
    }
    for (const type of RELEASES) addEventListener(type, release)
  }
  /** A press on what's in it holds on once it drags, selecting past the edge: a click on the text moves nothing. */
  const press = (down: PointerEvent) => {
    const drag = (e: PointerEvent) => {
      if (!e.buttons) return done()
      if (Math.abs(e.clientY - down.clientY) + Math.abs(e.clientX - down.clientX) < DRAG_PX) return
      done()
      hold()
    }
    const done = () => {
      removeEventListener('pointermove', drag)
      removeEventListener('pointerup', done)
      removeEventListener('pointercancel', done)
    }
    addEventListener('pointermove', drag)
    addEventListener('pointerup', done)
    addEventListener('pointercancel', done)
  }
  // Keys scroll it wherever the focus is, short of something being typed in.
  const onKey = (e: KeyboardEvent) => {
    if (SCROLL_KEYS.has(e.key) && !(e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable="true"]'))) touched()
  }
  document.addEventListener('keydown', onKey)
  onCleanup(() => document.removeEventListener('keydown', onKey))

  return {
    ref: (el: HTMLElement) => {
      scroller = el
      // What the reader can scroll it with besides the wheel and keys: the scrollbar (a press past its content box; an
      // overlay scrollbar's drag counts once it moves), selecting past the edge (a press that drags, but not on a
      // control, whose clicks fold and send), or a finger moving, wherever it started.
      el.addEventListener('pointerdown', (e) => {
        if (e.pointerType !== 'mouse' || onControl(e)) return
        if (e.target === el && (e.offsetX >= el.clientWidth || e.offsetY >= el.clientHeight)) hold()
        else press(e)
      })
      el.addEventListener('touchmove', hold, { passive: true })
      // And focus moving to something in it from the keyboard, e.g. Shift+Tab out of the composer, which scrolls to it.
      el.addEventListener('focusin', (e) => e.target instanceof Element && e.target.matches(':focus-visible') && touched())
    },
    // Moving up unsticks; reaching the bottom again resticks.
    onScroll: () => {
      const top = scroller.scrollTop
      if (top < lastTop - 0.5) {
        // Unless the reader didn't do anything that scrolls up: then it's what's in it, and it goes back. Content
        // shrinking pulls scrollTop in, a thought folding up or the composer emptying on send, and in WebKit the scroll
        // event can come after what follows has grown it again, short of the bottom. WebKit's scrolling can also put
        // back where a fling ended, after what's in it grew under the fling and this moved it to the new bottom.
        if (pinned && !readerMoved() && when()) return toBottom()
        if (fromBottom() > 1) pinned = false
      } else if (fromBottom() < 24) pinned = true
      lastTop = top
      if (key) remember(key, pinned ? undefined : spot())
    },
    // Unstick on the gesture itself, before streamed content can push the bottom away. Only a wheel up counts: one
    // down doesn't make a move up the reader's.
    onWheel: (e: WheelEvent) => {
      if (e.deltaY >= 0) return
      touched()
      if (scroller.scrollHeight > scroller.clientHeight) pinned = false
    },
    /** Follows anything that changes size while stuck, for the owner's lifetime: messages, streaming, blocks opening. */
    follow: (...els: Element[]) => {
      const observer = new ResizeObserver(() => pinned && when() && toBottom())
      for (const el of els) observer.observe(el)
      onCleanup(() => observer.disconnect())
    },
    /** Sticks it to the bottom and goes there, e.g. on sending. */
    pin: () => {
      pinned = true
      toBottom()
    },
    /** Lets it go, e.g. to scroll to something further up. */
    unpin: () => (pinned = false),
    /** Goes back to where it was scrolled up to last time, if it was, once `content` is on the page. */
    restore: (content: Element) => {
      const at = key ? recall<Spot>(key) : undefined
      if (at === undefined) return
      pinned = false
      settle(scroller, content, () => {
        if (typeof at === 'number') scroller.scrollTop = at
        else {
          const el = scrollAnchors(scroller).find((a) => a.dataset.scrollAnchor === at.anchor)
          if (!el) return
          el.dispatchEvent(new Event(DRAW_EVENT))
          scroller.scrollTop += el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + at.offset
        }
        lastTop = scroller.scrollTop
      })
    },
  }
}
