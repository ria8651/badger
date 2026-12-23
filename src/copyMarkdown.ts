/**
 * Selected rendered Markdown, as the Markdown it was drawn from. Never worked back out of the HTML: each block is
 * tagged with its own source as it's drawn (`data-md`, by Markdown.tsx), so what's copied is always some of what was
 * written. A selection within one block, e.g. a few words or some lines of code, is left as the text it is. One across
 * blocks copies each block it touches whole: a paragraph, a heading, a list item, a table row, except a code block's
 * selected lines, which are exactly their source.
 */

const UNIT = '[data-md]'
/** What's in rendered Markdown but not drawn from it: a code block's header and diagram, and comments shown in it. */
const NOT_TEXT = '.code-head, .diagram, .comment-host'

/** The part of `range` within `el`, if some of it is selected: some of its text, or the whole of it where it has none, like a rule or an image. */
function within(range: Range, el: Element): Range | undefined {
  if (!range.intersectsNode(el)) return
  const part = document.createRange()
  part.selectNodeContents(el)
  if (range.compareBoundaryPoints(Range.START_TO_START, part) > 0) part.setStart(range.startContainer, range.startOffset)
  if (range.compareBoundaryPoints(Range.END_TO_END, part) < 0) part.setEnd(range.endContainer, range.endOffset)
  return part.toString().trim() || !el.textContent?.trim() ? part : undefined
}

/** What a block's selected in: a code block drawn as its diagram is selected in the diagram, not its hidden code. */
const shown = (el: HTMLElement) => (el instanceof HTMLPreElement && el.hidden ? (el.closest('.code-block') ?? el) : el)

/** The blocks directly inside `scope`: those with no other block between. */
const children = (scope: Element) => [...scope.querySelectorAll<HTMLElement>(UNIT)].filter((el) => el.parentElement?.closest(`${UNIT}, .md`) === scope)

/**
 * Whether text of `scope`'s own, in none of `kids`, is selected: a list item's own words around a list in it, or
 * HTML written in the text, which isn't tagged with its source.
 */
function strays(range: Range, scope: Element, kids: Element[]) {
  const skip = new Set(kids)
  const walk = document.createTreeWalker(scope, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, (n) =>
    n instanceof Element ? (skip.has(n) || n.matches(NOT_TEXT) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP) : NodeFilter.FILTER_ACCEPT,
  )
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    if (!range.intersectsNode(n)) continue
    const part = document.createRange()
    part.selectNodeContents(n)
    if (range.compareBoundaryPoints(Range.START_TO_START, part) > 0) part.setStart(range.startContainer, range.startOffset)
    if (range.compareBoundaryPoints(Range.END_TO_END, part) < 0) part.setEnd(range.endContainer, range.endOffset)
    if (part.toString().trim()) return true
  }
  return false
}

/**
 * Which line of a code block a point in it is on, by how many line ends come before it, and whether it's at the
 * line's very start. Plain code ends its lines with newlines; highlighted code with `<br>`s.
 */
function lineAt(code: Element, node: Node, offset: number): { line: number; start: boolean } {
  const before = document.createRange()
  before.selectNodeContents(code)
  before.setEnd(node, offset)
  const brs = [...code.querySelectorAll('br')].filter((br) => before.intersectsNode(br) && before.comparePoint(br, 0) === 0)
  const text = before.toString()
  const line = brs.length + (text.match(/\n/g)?.length ?? 0)
  const last = brs.at(-1)
  let tail = text.slice(text.lastIndexOf('\n') + 1)
  if (last) {
    const after = document.createRange()
    after.setStartAfter(last)
    after.setEnd(node, offset)
    // Whichever line end is later.
    if (after.toString().length < tail.length) tail = after.toString()
  }
  return { line, start: tail === '' }
}

/** A code block's source, or only the lines selected of it, fenced the way it was. */
function code(pre: HTMLElement, part: Range): string {
  const raw = pre.dataset.md!
  if (pre.hidden) return raw
  const el = pre.querySelector('code') ?? pre
  const open = /^ {0,3}(`{3,}|~{3,}).*\n/.exec(raw)
  const body = open ? raw.slice(open[0].length).replace(/\n? {0,3}(`{3,}|~{3,})[ \t]*\n*$/, '') : raw.replace(/^( {4}|\t)/gm, '')
  const lines = body.split('\n')
  const from = lineAt(el, part.startContainer, part.startOffset).line
  const end = lineAt(el, part.endContainer, part.endOffset)
  // Dragged down to the start of a line, which leaves that line out.
  const to = end.start && end.line > from ? end.line - 1 : end.line
  if (from === 0 && to >= lines.length - 1) return raw
  return `${open ? open[0].trim() : '```'}\n${lines.slice(from, to + 1).join('\n')}\n${open?.[1] ?? '```'}`
}

/** The blocks directly in `scope` with some of them selected, and what is. */
const selected = (range: Range, scope: Element) =>
  children(scope).flatMap((el) => {
    const p = within(range, shown(el))
    return p ? [{ el, p }] : []
  })

const raw = (el: HTMLElement) => el.dataset.md!.replace(/^\n+/, '').trimEnd()

const isList = (el: Element) => el instanceof HTMLUListElement || el instanceof HTMLOListElement

/** A list item's marker, e.g. `- ` or `12. `, with the space after it, which its lines are indented by. */
const MARKER = /^\s*(?:[-*+]|\d+[.)])[ \t]+/
const marker = (item: string) => MARKER.exec(item)?.[0].length ?? 2

/**
 * A selected block's source: whole, but where it holds other blocks and only some of them are selected, e.g. a list
 * of which some items are, just those; and only the selected lines of a code block. A list item stays whole but for a
 * list in it, so it keeps its marker.
 */
function source(el: HTMLElement, part: Range): string {
  if (el instanceof HTMLPreElement) return code(el, part).trimEnd()
  const kids = selected(part, el)
  const whole = part.toString().trim() === (el.textContent ?? '').trim()
  if (!kids.length || whole || strays(part, el, kids.map((k) => k.el))) return raw(el)
  if (el instanceof HTMLLIElement) {
    if (!kids.every((k) => isList(k.el))) return raw(el)
    // Its own lines, then what's selected of the list in it, indented under them.
    const lines = raw(el).split('\n')
    const indent = marker(lines[0])
    const nested = lines.findIndex((l, i) => i > 0 && l.length - l.trimStart().length >= indent && MARKER.test(l))
    const head = lines.slice(0, nested < 0 ? 1 : nested).join('\n').trimEnd()
    return `${head}\n${join(el, kids).replace(/^(?=.)/gm, ' '.repeat(indent))}`
  }
  return join(el, kids)
}

/** The source of some of the blocks in `scope`, as they'd be written in it. */
function join(scope: HTMLElement, kids: { el: HTMLElement; p: Range }[]): string {
  if (scope instanceof HTMLTableElement) {
    const [head, line] = scope.dataset.md!.split('\n').filter((l) => l.trim())
    return [head, line, ...kids.filter((k) => !k.el.closest('thead')).map((k) => raw(k.el))].join('\n')
  }
  const parts = kids.map((k) => source(k.el, k.p))
  if (isList(scope)) return parts.join('\n')
  const text = parts.join('\n\n')
  return scope.matches('blockquote') ? text.replace(/^/gm, '> ').replace(/^> $/gm, '>') : text
}

/**
 * The Markdown of what's selected in rendered Markdown, or undefined where it's within one block, or not in rendered
 * Markdown, or across HTML written in it, and its text is the best copy.
 */
export function rangeMarkdown(range: Range): string | undefined {
  const common = range.commonAncestorContainer
  let scope: HTMLElement | null | undefined = (common instanceof Element ? common : common.parentElement)?.closest<HTMLElement>(`${UNIT}, .md`)
  for (;;) {
    if (!scope || scope instanceof HTMLPreElement) return
    const kids = selected(range, scope)
    if (!kids.length) return
    if (strays(range, scope, kids.map((k) => k.el))) return scope.matches('.md') ? undefined : raw(scope)
    if (kids.length > 1) return join(scope, kids)
    scope = kids[0].el
  }
}

/** Copies what's selected in rendered Markdown as Markdown for whatever takes text, and as it's shown for whatever takes HTML. */
export function copyAsMarkdown(e: ClipboardEvent) {
  const sel = getSelection()
  if (e.defaultPrevented || !e.clipboardData || !sel?.rangeCount || sel.isCollapsed) return
  const range = sel.getRangeAt(0)
  const markdown = rangeMarkdown(range)
  if (markdown === undefined) return
  // In what it's in, as the browser's own copy would be: list items still in their list, rows in their table.
  let content: Node = range.cloneContents()
  const common = range.commonAncestorContainer
  for (let el = common instanceof Element ? common : common.parentElement; el && !el.matches('.md'); el = el.parentElement) {
    const outer = el.cloneNode(false)
    outer.appendChild(content)
    content = outer
  }
  const html = document.createElement('div')
  html.append(content)
  for (const el of html.querySelectorAll(`${NOT_TEXT}, button, [hidden]`)) el.remove()
  for (const el of html.querySelectorAll('[data-md], [data-fence]')) {
    el.removeAttribute('data-md')
    el.removeAttribute('data-fence')
  }
  e.clipboardData.setData('text/plain', markdown)
  e.clipboardData.setData('text/html', html.innerHTML)
  e.preventDefault()
}
