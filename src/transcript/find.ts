import { createSignal } from 'solid-js'
import { resultText, toolLabel } from '../components/ToolCard.tsx'
import type { Index, Item } from './model.ts'

/*
 * Finding text in a chat. What matches is read from the transcript, not the page, so a match in a folded tool call or
 * thought counts too; going to one opens what it's folded into, then finds it on the page to highlight.
 */

/** One place a search matches: the row it's in, by the id it's drawn with, and which of the row's matches it is. */
export type FindMatch = { id: string; n: number }

/** What a search looks in besides what was said: Claude's thinking and its tool calls. Kept in this browser. */
export type FindScope = { thinking: boolean; tools: boolean }

const SCOPE_KEY = 'badger.findScope'
const [findScope, setScopeSignal] = createSignal<FindScope>({ thinking: false, tools: false, ...JSON.parse(localStorage.getItem(SCOPE_KEY) ?? '{}') })
export { findScope }

export function setFindScope(next: FindScope): void {
  setScopeSignal(next)
  localStorage.setItem(SCOPE_KEY, JSON.stringify(next))
}

/** A tool call's input's text, every string in it, nested ones too. */
const strings = (v: unknown): string[] =>
  typeof v === 'string' ? [v] : Array.isArray(v) ? v.flatMap(strings) : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : []

/** A row's text to search, and the id it's drawn with; undefined for rows that aren't searched, or can't be found yet. */
function searchable(item: Item, promptId: string | undefined, index: Index, scope: FindScope): { id: string; text: string } | undefined {
  switch (item.kind) {
    case 'user':
      return promptId ? { id: promptId, text: [item.text, ...(item.pastes ?? [])].join('\n') } : undefined
    case 'text':
      return item.id ? { id: item.id, text: item.text } : undefined
    case 'thinking':
      return scope.thinking && item.id ? { id: item.id, text: item.text } : undefined
    case 'tool': {
      if (!scope.tools) return
      const result = index.results.get(item.id)
      return { id: item.id, text: [toolLabel(item.name), ...strings(item.input), result ? resultText(result.content) : ''].join('\n') }
    }
  }
}

/** How many times `query`, lowercased, is in `text`. */
function count(text: string, query: string): number {
  const lower = text.toLowerCase()
  let n = 0
  for (let at = lower.indexOf(query); at >= 0; at = lower.indexOf(query, at + query.length)) n++
  return n
}

/** Every match of a search in a conversation's rows, in order. Case doesn't matter; the words have to be together. */
export function findMatches(items: Item[], promptIds: Map<Item, string>, index: Index, query: string, scope: FindScope): FindMatch[] {
  const q = query.toLowerCase()
  if (!q.trim()) return []
  return items.flatMap((item) => {
    const row = searchable(item, promptIds.get(item), index, scope)
    return row ? Array.from({ length: count(row.text, q) }, (_, n) => ({ id: row.id, n })) : []
  })
}

/** A row as it's drawn, by its id: a tool call or thought by its row, a reply by what comments on it go on. */
export const rowElement = (root: HTMLElement, id: string): HTMLElement | null =>
  root.querySelector(`[data-id="${CSS.escape(id)}"], [data-comments-on="${CSS.escape(id)}"]`)

/** Where a search's text is in an element, across the bits of text it's drawn as (highlighted code, formatting). */
export function rangesIn(el: HTMLElement, query: string): Range[] {
  const q = query.toLowerCase()
  if (!q) return []
  const nodes: Text[] = []
  const starts: number[] = []
  let text = ''
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    nodes.push(node as Text)
    starts.push(text.length)
    text += node.nodeValue ?? ''
  }
  // The node an offset into all the text falls in, and where in it.
  let at = 0
  const point = (offset: number, end: boolean): [Text, number] => {
    while (at < nodes.length - 1 && (end ? starts[at + 1] < offset : starts[at + 1] <= offset)) at++
    return [nodes[at], offset - starts[at]]
  }
  const ranges: Range[] = []
  const lower = text.toLowerCase()
  for (let i = lower.indexOf(q); i >= 0; i = lower.indexOf(q, i + q.length)) {
    const range = document.createRange()
    range.setStart(...point(i, false))
    range.setEnd(...point(i + q.length, true))
    ranges.push(range)
  }
  return ranges
}

/**
 * Scrolls a range into the middle of everything it scrolls in, innermost first: a code block's own scroll as well as
 * the chat's. An element's scrollIntoView would centre the element, and a long block of code is all one element.
 */
export function scrollToRange(range: Range): void {
  for (let el = range.startContainer.parentElement; el; el = el.parentElement) {
    const style = getComputedStyle(el)
    const r = range.getBoundingClientRect()
    const box = el.getBoundingClientRect()
    if (el.scrollHeight > el.clientHeight && /auto|scroll/.test(style.overflowY)) el.scrollTop += r.top + r.height / 2 - (box.top + box.height / 2)
    if (el.scrollWidth > el.clientWidth && /auto|scroll/.test(style.overflowX)) el.scrollLeft += r.left + r.width / 2 - (box.left + box.width / 2)
  }
}

const supported =typeof CSS !== 'undefined' && 'highlights' in CSS

/** Marks every match on the page, and the one gone to more strongly. One set for the page: one chat's find at a time. */
export function highlight(all: Range[], current: Range | undefined): void {
  if (!supported) return
  CSS.highlights.set('find', new Highlight(...all))
  CSS.highlights.set('find-current', new Highlight(...(current ? [current] : [])))
}

export function clearHighlight(): void {
  if (!supported) return
  CSS.highlights.delete('find')
  CSS.highlights.delete('find-current')
}
