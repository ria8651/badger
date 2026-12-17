import { createEffect, createMemo, createSignal, on, onCleanup, onMount, type Accessor } from 'solid-js'
import { Brain, ChevronDown, ChevronUp, Wrench, X } from '../icons'
import { clearHighlight, drawnRows, findMatches, findScope, highlight, rangesIn, scrollToRange, setFindScope, type FindMatch } from '../transcript/find.ts'
import type { Index, Item } from '../transcript/model.ts'
import { reveal, revealed, showAllIn } from './ToolCard.tsx'
import { undrawnHolding } from '../transcript/segments.tsx'

/**
 * Finding text in a chat, as a bar over the top of its transcript: Enter goes to the next match, Shift+Enter the one
 * before, Escape closes it. Matches in folded rows count, and going to one opens it.
 */
export function FindBar(props: {
  /** The transcript as drawn. */
  content: HTMLElement
  /** What scrolls it: matches are marked near what's on screen, and a search starts from there. */
  scroller: HTMLElement
  items: Accessor<{ items: Item[]; promptIds: Map<Item, string> }>
  index: Accessor<Index>
  /** Asked to put the cursor back in the bar, e.g. by Cmd+F pressed again: given a way to. */
  onReady: (focus: () => void) => void
  /** Before scrolling to a match, e.g. so the transcript stops following its end. */
  onJump: () => void
  onClose: () => void
}) {
  let input!: HTMLInputElement
  const [query, setQuery] = createSignal('')
  const [at, setAt] = createSignal(0)
  const matches = createMemo(() => findMatches(props.items().items, props.items().promptIds, props.index(), query(), findScope()))
  const current = (): FindMatch | undefined => matches()[at()]

  /** Marks the matches on screen and near it, and the one gone to; what it returns is that one's range, if it's drawn. */
  const mark = () => {
    const q = query()
    const rows = drawnRows(props.content)
    const m = current()
    const el = m && rows.get(m.id)
    const mine = el ? rangesIn(el, q) : []
    // A row can draw its text differently from how it's saved, so it can have fewer matches on the page.
    const range = m && mine[Math.min(m.n, mine.length - 1)]
    // Not every row: a short search in a long chat matches too much to mark all of it as the page changes.
    const view = props.scroller.getBoundingClientRect()
    const near = (r: HTMLElement) => {
      const b = r.getBoundingClientRect()
      return b.bottom >= view.top - view.height && b.top <= view.bottom + view.height
    }
    const all = [...new Set(matches().map((m) => m.id))].flatMap((id) => {
      if (id === m?.id) return mine
      const r = rows.get(id)
      return r && near(r) ? rangesIn(r, q) : []
    })
    highlight(all, range)
    // Fewer than it has saved can be an output cut off before the match.
    return { el, range, short: !!m && mine.length <= m.n }
  }

  /** Opens what the match gone to is folded into, then scrolls it into the middle. */
  let jump = 0
  const go = () => {
    const m = current()
    mark()
    if (!m) return
    reveal(m.id)
    props.onJump()
    cancelAnimationFrame(jump)
    jump = requestAnimationFrame(() => {
      revealed()
      jumped = Date.now()
      const marked = mark()
      scrollTo(marked)
      // Shown in full, it's marked and scrolled to again as the page redraws.
      if (marked.short) showAllIn(m.id)
    })
  }
  /** When the last match was gone to: the page redrawing just after, e.g. code being highlighted, scrolls to it again. */
  let jumped = 0
  const scrollTo = ({ el, range }: ReturnType<typeof mark>) => (range ? scrollToRange(range) : el?.scrollIntoView({ block: 'center' }))

  // A new search starts at the first match on or below the top of the screen, or the last there is.
  createEffect(
    on([query, findScope], () => {
      const top = props.scroller.getBoundingClientRect().top
      const rows = drawnRows(props.content)
      const below = new Map<string, boolean>()
      const first = matches().findIndex((m) => {
        // One in a part of a long chat not drawn yet is where that part is.
        const at = rows.get(m.id) ?? undrawnHolding(props.content, m.id)
        if (!below.has(m.id)) below.set(m.id, (at?.getBoundingClientRect().bottom ?? -Infinity) >= top)
        return below.get(m.id)
      })
      setAt(first >= 0 ? first : Math.max(0, matches().length - 1))
      go()
    }),
  )
  // Matches come and go as Claude works; the one gone to stays in range.
  createEffect(on(() => matches().length, (n) => at() >= n && setAt(Math.max(0, n - 1)), { defer: true }))

  const step = (by: number) => {
    const n = matches().length
    if (!n) return
    setAt((at() + by + n) % n)
    go()
  }

  // Marked again as the page changes under it (rows opening, code being highlighted, replies streaming) and as it
  // scrolls, bringing other matches near; at most once a frame.
  let frame = 0
  const remark = () => {
    if (frame) return
    frame = requestAnimationFrame(() => {
      frame = 0
      const marked = mark()
      if (Date.now() - jumped < 500) scrollTo(marked)
    })
  }
  const observer = new MutationObserver(remark)
  onMount(() => {
    observer.observe(props.content, { childList: true, subtree: true, characterData: true })
    props.scroller.addEventListener('scroll', remark, { passive: true })
    const focus = () => {
      input.focus()
      input.select()
    }
    focus()
    props.onReady(focus)
  })
  onCleanup(() => {
    observer.disconnect()
    props.scroller.removeEventListener('scroll', remark)
    cancelAnimationFrame(frame)
    cancelAnimationFrame(jump)
    clearHighlight()
  })

  const toggle = (on: boolean) =>
    `grid size-6 shrink-0 place-items-center rounded-md transition-colors ${on ? 'bg-surface text-fg' : 'text-fg-3 hover:text-fg-2'}`
  const button = 'grid size-6 shrink-0 place-items-center rounded-md text-fg-2 transition-colors hover:bg-surface hover:text-fg disabled:text-fg-3 disabled:hover:bg-transparent'

  return (
    <div class="absolute top-2 right-4 z-20 flex items-center gap-0.5 rounded-lg border border-edge bg-bg py-1 pr-1 pl-2.5 text-ui shadow-(--shadow-control)">
      <input
        ref={input}
        value={query()}
        onInput={(e) => setQuery(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            step(e.shiftKey ? -1 : 1)
          } else if (e.key === 'Escape') {
            e.preventDefault()
            props.onClose()
          }
        }}
        placeholder="Find in chat"
        aria-label="Find in chat"
        spellcheck={false}
        class="w-44 bg-transparent outline-none placeholder:text-fg-3 pointer-coarse:text-base"
      />
      <span class="w-14 shrink-0 text-right text-xs text-fg-3 tabular-nums">{query() ? (matches().length ? `${at() + 1} / ${matches().length}` : 'No results') : ''}</span>
      <div class="mx-1 h-4 w-px bg-line" />
      <button
        type="button"
        title="Search Claude’s thinking"
        aria-pressed={findScope().thinking}
        onClick={() => setFindScope({ ...findScope(), thinking: !findScope().thinking })}
        class={toggle(findScope().thinking)}
      >
        <Brain class="size-3.5" />
      </button>
      <button
        type="button"
        title="Search tool calls and their output"
        aria-pressed={findScope().tools}
        onClick={() => setFindScope({ ...findScope(), tools: !findScope().tools })}
        class={toggle(findScope().tools)}
      >
        <Wrench class="size-3.5" />
      </button>
      <div class="mx-1 h-4 w-px bg-line" />
      <button type="button" title="Previous match (Shift+Enter)" disabled={!matches().length} onClick={() => step(-1)} class={button}>
        <ChevronUp class="size-3.5" />
      </button>
      <button type="button" title="Next match (Enter)" disabled={!matches().length} onClick={() => step(1)} class={button}>
        <ChevronDown class="size-3.5" />
      </button>
      <button type="button" title="Close (Escape)" onClick={() => props.onClose()} class={button}>
        <X class="size-3.5" />
      </button>
    </div>
  )
}
