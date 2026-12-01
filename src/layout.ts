import { createSignal } from 'solid-js'
import { api } from './api.ts'
import { LOCAL } from './machines.ts'
import { wsKey, type Ws } from './terminals.ts'

/**
 * The panels around a chat. The chat is a fixed leaf of a split tree; the
 * other leaves are tab groups of views. Laid out per workspace, so every chat
 * in one sees the same panels, and per browser tab, so two tabs can differ.
 */

/**
 * Something a panel shows: a terminal, a port's preview, a subagent or
 * background task of a chat, by the tool call that started it, a chat's
 * plan, something sent with one of its prompts, its side chats, or the diff
 * of its checkout. Tasks, plans, attachments, side chats and diffs are their
 * chat's own, so they only show beside it.
 */
export type View =
  | { kind: 'terminal'; id: string }
  | PreviewView
  | { kind: 'task'; session: string; id: string }
  | PlanView
  | AttachmentView
  | BtwView
  | DiffView
  | FilesView
  | FileView
/**
 * What a port serves, in a frame; id is the port. Path is where the page is:
 * where it was opened, then wherever it's gone since. Opening it again
 * changes path, and bumps nav, which reloads it.
 */
export type PreviewView = { kind: 'preview'; id: string; name?: string; path?: string; nav?: number }
/** The plan a chat is proposing, or last proposed. One per chat, so a revised plan takes the old one's place. */
export type PlanView = { kind: 'plan'; session: string }
export const planView = (session: string): PlanView => ({ kind: 'plan', session })
/**
 * Something that went in with a prompt, e.g. a paste or a memory file. By reference: the prompt's message
 * and which `part` of it (`paste:<n>` or `context:<n>`), so layouts don't keep copies of what can be big.
 */
export type AttachmentView = { kind: 'attachment'; session: string; prompt: string; part: string }
/** A chat's side chats (/btw), one panel for them all. Which it shows is kept per browser tab, in btw.ts. */
export type BtwView = { kind: 'btw'; session: string }
export const btwView = (session: string): BtwView => ({ kind: 'btw', session })
/** The changes in a chat's checkout, to read without Claude explaining them, with a way on to a guided review. */
export type DiffView = { kind: 'diff'; session: string }
export const diffView = (session: string): DiffView => ({ kind: 'diff', session })
/** The files of a chat's checkout as a tree, all of them or only those changed, each opening in a tab of its own. */
export type FilesView = { kind: 'files'; session: string; mode?: 'all' | 'changes' }
export const filesView = (session: string, mode?: FilesView['mode']): FilesView => ({ kind: 'files', session, mode })
/**
 * A file on its chat's machine, by absolute path: all of it, or its changes. `line` is where to go, and opening it
 * again bumps `nav`, which goes there again.
 */
export type FileView = { kind: 'file'; session: string; path: string; line?: number; mode?: 'file' | 'rendered' | 'diff'; nav?: number }
export const viewKey = (v: View) =>
  v.kind === 'task'
    ? `task:${v.session}:${v.id}`
    : v.kind === 'plan' || v.kind === 'btw' || v.kind === 'diff' || v.kind === 'files'
      ? `${v.kind}:${v.session}`
      : v.kind === 'attachment'
        ? `attachment:${v.session}:${v.prompt}:${v.part}`
        : v.kind === 'file'
          ? `file:${v.session}:${v.path}`
          : `${v.kind}:${v.id}`
/** The chat a view belongs to, if it only shows beside one. */
export const sessionOf = (v: View) =>
  v.kind === 'task' || v.kind === 'plan' || v.kind === 'attachment' || v.kind === 'btw' || v.kind === 'diff' || v.kind === 'files' || v.kind === 'file' ? v.session : undefined

/**
 * A tab group. One with no tabs is only kept once every panel's closed, out of sight, so the next view
 * goes back where they were.
 */
export type Group = { type: 'group'; id: string; views: View[]; active?: string }
export type Leaf = { type: 'chat' } | Group
export type Split = { type: 'split'; dir: 'row' | 'col'; children: Node[]; sizes: number[] }
export type Node = Leaf | Split

export interface Layout {
  tree: Node
  /**
   * The one pane filling the screen, the rest kept for when they come back: 'chat' with the panels put away,
   * or a group's id.
   */
  zoom?: string
  /** The group last worked in, where new views go. */
  focus?: string
  /** On narrow screens every panel shares one group under the chat: its share of the height. */
  narrow?: number
  /** The chats last opened here, latest first. Only theirs keep their tasks, plans and attachments. */
  recent?: string[]
  /** When a chat was last opened here, so a new workspace can start from the latest one's arrangement. */
  used?: number
}

/** How many chats in a workspace keep their own panels while they're away. */
const RECENT_CHATS = 20

const wideQuery = matchMedia('(min-width: 768px)')
const [wide, setWide] = createSignal(wideQuery.matches)
wideQuery.addEventListener('change', (e) => setWide(e.matches))
/** Wide enough to tile panels; narrower, they share one group under the chat. */
export { wide }

export const mac = /Mac|iPhone|iPad/.test(navigator.userAgent)
/** The key held to open a link where a plain click edits: Cmd on a Mac, Ctrl elsewhere. */
export const MOD = mac ? '⌘' : 'Ctrl'
/** The chord every layout shortcut starts with: Cmd+K on a Mac, Ctrl+K elsewhere. */
export const LEADER = mac ? '⌘K' : 'Ctrl+K'
export const isLeader = (e: KeyboardEvent) =>
  e.key.toLowerCase() === 'k' && (mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) && !e.altKey && !e.shiftKey

export type Edge = 'left' | 'right' | 'top' | 'bottom'
export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

/** A length on screen: a fraction of the container plus a number of gutters, the theme's space between panes. */
export interface Len {
  f: number
  g: number
}
/** Where a pane or gutter is drawn, gutters included; Rect leaves them out. */
export interface Box {
  x: Len
  y: Len
  w: Len
  h: Len
}
const len = (f: number, g = 0): Len => ({ f, g })
const plus = (a: Len, b: Len): Len => ({ f: a.f + b.f, g: a.g + b.g })
const times = (a: Len, k: number): Len => ({ f: a.f * k, g: a.g * k })

/** A share of a box, from `from` to `to` along x or y, as fractions of it. */
export function part(b: Box, dir: 'row' | 'col', from: number, to: number): Box {
  return dir === 'row' ? { ...b, x: plus(b.x, times(b.w, from)), w: times(b.w, to - from) } : { ...b, y: plus(b.y, times(b.h, from)), h: times(b.h, to - from) }
}

export const CHAT: Leaf = { type: 'chat' }
const EMPTY: Layout = { tree: CHAT, zoom: 'chat' }

let counter = 0
const newGroupId = () => `g${Date.now().toString(36)}${(counter++).toString(36)}`

export const leafId = (n: Leaf) => (n.type === 'chat' ? 'chat' : n.id)
export const leaves = (n: Node): Leaf[] => (n.type === 'split' ? n.children.flatMap(leaves) : [n])
export const groupsOf = (n: Node) => leaves(n).filter((l): l is Group => l.type === 'group')
export const groupOf = (n: Node, key: string) => groupsOf(n).find((g) => g.views.some((v) => viewKey(v) === key))
export const viewsOf = (n: Node) => groupsOf(n).flatMap((g) => g.views)
/** The tab showing: the one picked, if it's still there, else the first. */
export const activeOf = (g: Group) => (g.views.some((v) => viewKey(v) === g.active) ? g.active! : viewKey(g.views[0]))

function mapGroups(n: Node, f: (g: Group) => Group): Node {
  if (n.type === 'split') return { ...n, children: n.children.map((c) => mapGroups(c, f)) }
  return n.type === 'group' ? f(n) : n
}

/**
 * Drops empty groups, unwraps splits left with one child and folds splits into a parent going the same way.
 * With nothing left in any group, one stays, `keep` if it's there, so the next view goes back where they were.
 */
function normalize(tree: Node, keep?: string): Node {
  const empty = groupsOf(tree).filter((g) => !g.views.length)
  const kept = viewsOf(tree).length ? undefined : (empty.find((g) => g.id === keep) ?? empty[0])?.id
  return tidy(tree, kept)
}

function tidy(n: Node, kept: string | undefined): Node {
  if (n.type !== 'split') return n
  const children: Node[] = []
  const sizes: number[] = []
  n.children.forEach((c, i) => {
    const k = tidy(c, kept)
    if (k.type === 'group' && !k.views.length && k.id !== kept) return
    if (k.type === 'split' && k.dir === n.dir) {
      k.children.forEach((g, j) => (children.push(g), sizes.push(n.sizes[i] * k.sizes[j])))
    } else {
      children.push(k)
      sizes.push(n.sizes[i])
    }
  })
  if (!children.length) return { type: 'group', id: '', views: [] }
  if (children.length === 1) return children[0]
  const total = sizes.reduce((a, b) => a + b, 0)
  return { ...n, children, sizes: sizes.map((s) => s / total) }
}

export function removeView(tree: Node, key: string): Node {
  const from = groupOf(tree, key)
  if (!from) return tree
  return normalize(
    mapGroups(tree, (g) => (g.id === from.id ? { ...g, views: g.views.filter((v) => viewKey(v) !== key) } : g)),
    from.id,
  )
}

/** Adds a view to a group, at the end or before the tab at `index`; one already there only moves if given an index. */
export function addToGroup(tree: Node, groupId: string, view: View, activate = true, index?: number): Node {
  const key = viewKey(view)
  return mapGroups(tree, (g) => {
    if (g.id !== groupId) return g
    const i = g.views.findIndex((v) => viewKey(v) === key)
    if (i >= 0 && index === undefined) return { ...g, active: activate ? key : g.active }
    const views = g.views.filter((v) => viewKey(v) !== key)
    // The index counts the tab itself, if it was here: past it, that's one less.
    const at = index === undefined ? views.length : Math.min(i >= 0 && index > i ? index - 1 : index, views.length)
    views.splice(at, 0, i >= 0 ? g.views[i] : view)
    return { ...g, views, active: activate ? key : g.active }
  })
}

function replaceView(tree: Node, view: View): Node {
  return mapGroups(tree, (g) => ({ ...g, views: g.views.map((v) => (viewKey(v) === viewKey(view) ? view : v)) }))
}

export function setActive(tree: Node, key: string): Node {
  return mapGroups(tree, (g) => (g.views.some((v) => viewKey(v) === key) ? { ...g, active: key } : g))
}

/** Puts a leaf beside another (the chat or a group), taking `share` of that one's room. */
function insertBeside(tree: Node, target: string, edge: Edge, leaf: Leaf, share: number): Node {
  const dir = edge === 'left' || edge === 'right' ? 'row' : 'col'
  const after = edge === 'right' || edge === 'bottom'
  const go = (n: Node): Node => {
    if (n.type === 'split') {
      const i = n.children.findIndex((c) => c.type !== 'split' && leafId(c) === target)
      if (i >= 0 && n.dir === dir) {
        const children = [...n.children]
        const sizes = [...n.sizes]
        const part = sizes[i] * share
        sizes[i] -= part
        children.splice(after ? i + 1 : i, 0, leaf)
        sizes.splice(after ? i + 1 : i, 0, part)
        return { ...n, children, sizes }
      }
      return { ...n, children: n.children.map(go) }
    }
    if (leafId(n) !== target) return n
    return { type: 'split', dir, children: after ? [n, leaf] : [leaf, n], sizes: after ? [1 - share, share] : [share, 1 - share] }
  }
  return normalize(go(tree))
}

/** A new group of these views beside the target. Next to the chat it takes less, so the chat stays the main thing. */
export function splitWith(tree: Node, target: string, edge: Edge, views: View[]): { tree: Node; group: string } {
  const group: Group = { type: 'group', id: newGroupId(), views, active: viewKey(views[0]) }
  return { tree: insertBeside(tree, target, edge, group, target === 'chat' ? 0.4 : 0.5), group: group.id }
}

/** Where a dragged tab was dropped: into a group, before its tab at `index` if on its tab bar, or beside a leaf to make a new one. */
export type Drop = { target: string; zone: Edge | 'center'; index?: number }

export function moveView(tree: Node, key: string, drop: Drop): { tree: Node; group?: string } {
  const from = groupOf(tree, key)
  if (!from) return { tree }
  const view = from.views.find((v) => viewKey(v) === key)!
  if (drop.target === from.id && drop.zone === 'center') return { tree: addToGroup(tree, from.id, view, true, drop.index), group: from.id }
  if (drop.target === from.id && from.views.length === 1) return { tree }
  const rest = removeView(tree, key)
  if (drop.zone === 'center') return { tree: addToGroup(rest, drop.target, view, true, drop.index), group: drop.target }
  return splitWith(rest, drop.target, drop.zone, [view])
}

export function setSizes(tree: Node, path: number[], sizes: number[]): Node {
  if (tree.type !== 'split') return tree
  if (!path.length) return { ...tree, sizes }
  const [i, ...rest] = path
  return { ...tree, children: tree.children.map((c, j) => (j === i ? setSizes(c, rest, sizes) : c)) }
}

export interface Divider {
  /** Child indexes from the root to the split. */
  path: number[]
  /** The boundary is before this child. */
  index: number
  dir: 'row' | 'col'
  /** The whole split, so a drag can be turned into its sizes. */
  split: Rect
  sizes: number[]
  /** The room the split's children share along its direction: the split less its gutters. */
  room: Len
  /** Where the boundary is, as a fraction of the container along the split's direction. */
  at: number
  /** The gutter itself, which is what's dragged. */
  gutter: Box
}

/** Where a vertical and a horizontal gutter meet, for dragging both at once. */
export interface Junction {
  /** The gutter between side-by-side panes. */
  vertical: Divider
  /** The gutter between stacked ones. */
  horizontal: Divider
}

/**
 * Every leaf's rectangle and every boundary between them. Rects are fractions
 * of the container, for finding panes; boxes are where they're drawn, with a
 * gutter between each pair of siblings.
 */
export function measure(tree: Node): { rects: Map<string, Rect>; boxes: Map<string, Box>; dividers: Divider[]; junctions: Junction[] } {
  const rects = new Map<string, Rect>()
  const boxes = new Map<string, Box>()
  const dividers: Divider[] = []
  const walk = (n: Node, r: Rect, b: Box, path: number[]) => {
    if (n.type !== 'split') {
      rects.set(leafId(n), r)
      boxes.set(leafId(n), b)
      return
    }
    const row = n.dir === 'row'
    const start = row ? b.x : b.y
    const room = plus(row ? b.w : b.h, len(0, 1 - n.children.length))
    let offset = 0
    n.children.forEach((c, i) => {
      const s = n.sizes[i]
      const child = row ? { ...r, x: r.x + offset * r.w, w: s * r.w } : { ...r, y: r.y + offset * r.h, h: s * r.h }
      const from = plus(plus(start, times(room, offset)), len(0, i))
      const size = times(room, s)
      const box = row ? { ...b, x: from, w: size } : { ...b, y: from, h: size }
      if (i > 0) {
        const at = plus(from, len(0, -1))
        const gutter = row ? { ...b, x: at, w: len(0, 1) } : { ...b, y: at, h: len(0, 1) }
        dividers.push({ path, index: i, dir: n.dir, split: r, sizes: n.sizes, room, at: row ? child.x : child.y, gutter })
      }
      walk(c, child, box, [...path, i])
      offset += s
    })
  }
  walk(tree, { x: 0, y: 0, w: 1, h: 1 }, { x: len(0), y: len(0), w: len(1), h: len(1) }, [])

  // A horizontal gutter meets a vertical one where each reaches the other's line, ends included.
  const e = 1e-6
  const junctions: Junction[] = []
  for (const vertical of dividers.filter((d) => d.dir === 'row'))
    for (const horizontal of dividers.filter((d) => d.dir === 'col'))
      if (
        horizontal.at >= vertical.split.y - e &&
        horizontal.at <= vertical.split.y + vertical.split.h + e &&
        vertical.at >= horizontal.split.x - e &&
        vertical.at <= horizontal.split.x + horizontal.split.w + e
      )
        junctions.push({ vertical, horizontal })
  return { rects, boxes, dividers, junctions }
}

/** On narrow screens: the chat, and under it one group holding every view, showing the focused group's tab. */
export function narrowTree(tree: Node, l: Layout): Node {
  const groups = groupsOf(tree)
  const main = groups.find((g) => g.id === l.focus) ?? groups[0]
  if (!main) return CHAT
  const merged: Group = { type: 'group', id: main.id, views: groups.flatMap((g) => g.views), active: activeOf(main) }
  const share = l.narrow ?? 0.45
  return { type: 'split', dir: 'col', children: [CHAT, merged], sizes: [1 - share, share] }
}

// ── One chat's view of its workspace's panels ──
//
// The layout is what was arranged, for every chat in the workspace; what a chat shows is worked out
// from it, never written back. So switching chats changes nothing stored: there's nothing to tidy
// up after the switch, and so nothing that shows for a moment and goes, and a chat's own tasks,
// plans and attachments are where they were when it's opened again.

/** For each split in a chat's tree that isn't the stored one: where the stored one is, and which of its children it kept. */
const sources = new WeakMap<Split, { path: number[]; index: number[] }>()

/**
 * The panels one chat sees: the workspace's, less other chats' tasks, plans and attachments, and
 * the groups and splits left empty without them. Splits aren't folded together, so each is one
 * stored split with some of its children, and resizing it can be put back there.
 */
export function shownTree(tree: Node, session: string): Node {
  const mine = (v: View) => (sessionOf(v) ?? session) === session
  if (groupsOf(tree).every((g) => g.views.length && g.views.every(mine))) return tree
  const go = (n: Node, path: number[]): Node | undefined => {
    if (n.type === 'chat') return n
    if (n.type === 'group') {
      const views = n.views.filter(mine)
      return !views.length ? undefined : views.length === n.views.length ? n : { ...n, views }
    }
    const kept = n.children.flatMap((c, i) => {
      const k = go(c, [...path, i])
      return k ? [{ node: k, index: i }] : []
    })
    if (kept.length < 2) return kept[0]?.node
    const total = kept.reduce((a, k) => a + n.sizes[k.index], 0)
    const split: Split = { ...n, children: kept.map((k) => k.node), sizes: kept.map((k) => n.sizes[k.index] / total) }
    sources.set(split, { path, index: kept.map((k) => k.index) })
    return split
  }
  return go(tree, []) ?? CHAT
}

/** Resizes a split as one chat sees it, `path` and `sizes` being in its shownTree. Panes it doesn't show keep their share. */
export function resizeShown(tree: Node, session: string, path: number[], sizes: number[]): Node {
  const shown = shownTree(tree, session)
  if (shown === tree) return setSizes(tree, path, sizes)
  let n = shown
  for (const i of path) if (n.type === 'split') n = n.children[i]
  const src = n.type === 'split' ? sources.get(n) : undefined
  let stored = tree
  for (const i of src?.path ?? []) if (stored.type === 'split') stored = stored.children[i]
  if (!src || stored.type !== 'split') return tree
  const room = src.index.reduce((a, i) => a + stored.sizes[i], 0)
  const next = [...stored.sizes]
  src.index.forEach((j, i) => (next[j] = sizes[i] * room))
  return setSizes(tree, src.path, next)
}

/** Moves a tab as one chat sees it: a tab-bar index counts only the tabs it shows. */
export function moveShown(tree: Node, session: string, key: string, drop: Drop): { tree: Node; group?: string } {
  if (drop.index === undefined) return moveView(tree, key, drop)
  const stored = groupsOf(tree).find((g) => g.id === drop.target)
  const shown = groupsOf(shownTree(tree, session)).find((g) => g.id === drop.target)
  const before = shown?.views[drop.index]
  const index = before ? stored!.views.findIndex((v) => viewKey(v) === viewKey(before)) : stored?.views.length
  return moveView(tree, key, { ...drop, index })
}

/**
 * Where a view goes when it isn't anywhere yet: with others of its kind its chat sees, in `into` if they're
 * there; else `into` if its chat sees it, else any panel it sees. Only with none showing does it go to one its
 * chat doesn't see: with others of its kind, else `into`. Failing all of those, a new group beside the chat.
 */
function place(tree: Node, session: string, view: View, into: string | undefined, edge: Edge): { tree: Node; group: string } {
  const groups = groupsOf(tree)
  const shown = groupsOf(shownTree(tree, session))
  const ofKind = (g: Group) => g.views.some((v) => v.kind === view.kind)
  const kin = shown.filter(ofKind)
  const to = (
    kin.find((g) => g.id === into) ??
    kin[0] ??
    shown.find((g) => g.id === into) ??
    shown[0] ??
    groups.find(ofKind) ??
    groups.find((g) => g.id === into)
  )?.id
  if (to) return { tree: addToGroup(tree, to, view), group: to }
  return splitWith(tree, 'chat', edge, [view])
}

/**
 * The group a chat's new view goes to if none of its kind are open: the one last worked in, if the chat sees it,
 * else one it does. Failing those, one holding only other chats' views, or the one kept with every panel closed.
 */
function focused(l: Layout, tree: Node, session: string): string | undefined {
  const groups = groupsOf(tree)
  const shown = new Set(groupsOf(shownTree(tree, session)).map((g) => g.id))
  const focus = groups.find((g) => g.id === l.focus)
  return (focus && shown.has(focus.id) ? focus : (groups.find((g) => shown.has(g.id)) ?? focus ?? groups[0]))?.id
}

// ── State, per workspace: a root on a machine ──

const KEY = 'badger.layouts'

/** A terminal view with the machine in its id, as the browser's ids are now: `<machine>.<id>`. */
function withMachine(g: Group): Group {
  if (!g.views.some((v) => v.kind === 'terminal' && !v.id.includes('.'))) return g
  const fix = (key: string) => (key.startsWith('terminal:') && !key.includes('.') ? `terminal:${LOCAL}.${key.slice('terminal:'.length)}` : key)
  const views = g.views.map((v): View => (v.kind === 'terminal' && !v.id.includes('.') ? { ...v, id: `${LOCAL}.${v.id}` } : v))
  return { ...g, views, active: g.active && fix(g.active) }
}

function load(storage: Storage): Record<string, Layout> | undefined {
  try {
    const raw = storage.getItem(KEY)
    const all = raw ? (JSON.parse(raw) as Record<string, Layout>) : undefined
    // Anything without its chat is from a bug or an older shape; start that one over.
    for (const root in all) if (!leaves(all[root].tree).some((l) => l.type === 'chat')) delete all[root]
    // Saved before there were other machines, terminals were their bare ids; those are all the hub's own.
    for (const root in all) all[root] = { ...all[root], tree: mapGroups(all[root].tree, withMachine) }
    // Saved before any panel could fill the screen, only the chat could, by putting the panels away.
    for (const root in all) {
      const { hidden, ...rest } = all[root] as Layout & { hidden?: boolean }
      if (hidden !== undefined) all[root] = { ...rest, zoom: hidden ? 'chat' : undefined }
    }
    // Saved when every closed panel was kept, out of sight: now only one is, with nothing else open.
    for (const root in all) {
      const tree = normalize(all[root].tree, all[root].focus)
      all[root] = { ...all[root], tree, focus: groupsOf(tree).some((g) => g.id === all[root].focus) ? all[root].focus : undefined }
    }
    return all
  } catch {
    return undefined
  }
}

// This tab's own layouts survive reloads; a new tab starts from the last one saved anywhere.
const [layouts, setLayouts] = createSignal<Record<string, Layout>>(load(sessionStorage) ?? load(localStorage) ?? {})

// Saved a moment after the last change rather than on every one, since dragging a divider changes it on every
// pointer move; and before the page goes, so nothing's lost.
let saveTimer: ReturnType<typeof setTimeout> | undefined
function save() {
  clearTimeout(saveTimer)
  saveTimer = undefined
  const json = JSON.stringify(layouts())
  sessionStorage.setItem(KEY, json)
  localStorage.setItem(KEY, json)
}
addEventListener('pagehide', () => saveTimer !== undefined && save())

export const layoutOf = (ws: Ws): Layout => layouts()[wsKey(ws)] ?? EMPTY

/** Where a workspace with nothing laid out yet starts: the last one used's panel last worked in, with nothing in it. */
function fresh(): Layout {
  let last: Layout | undefined
  for (const l of Object.values(layouts())) if ((l.used ?? 0) > (last?.used ?? 0)) last = l
  if (!last) return EMPTY
  return { tree: normalize(mapGroups(last.tree, (g) => ({ type: 'group', id: g.id, views: [] })), last.focus), zoom: 'chat' }
}

export function updateLayout(ws: Ws, change: (l: Layout) => Layout): void {
  const before = layouts()[wsKey(ws)] ?? fresh()
  let after = change(before)
  if (after === before) return
  // Its group may have closed, or gone with a chat not opened for a while.
  if (after.focus && !groupsOf(after.tree).some((g) => g.id === after.focus)) after = { ...after, focus: undefined }
  if (after.zoom && after.zoom !== 'chat' && !groupsOf(after.tree).some((g) => g.id === after.zoom)) after = { ...after, zoom: undefined }
  const next = { ...layouts(), [wsKey(ws)]: after }
  setLayouts(next)
  clearTimeout(saveTimer)
  saveTimer = setTimeout(save, 300)
}

/**
 * What a chat has on screen: its panels around it as the screen's width lays them out, or just the pane filling the
 * screen. A panel it doesn't see can't fill it, so it shows them all then. With `unzoomed`, as it would be with no
 * panel filling the screen; put away, they stay put away.
 */
export function screenTree(ws: Ws, session: string, unzoomed = false): Node {
  const l = layoutOf(ws)
  if (l.zoom === 'chat') return CHAT
  const tree = shownTree(l.tree, session)
  const screen = wide() ? tree : narrowTree(tree, l)
  if (unzoomed || !groupsOf(tree).some((g) => g.id === l.zoom)) return screen
  // On narrow screens every panel is in the one group.
  return wide() ? groupsOf(tree).find((g) => g.id === l.zoom)! : groupsOf(screen)[0]
}

/**
 * With `leaf` ('chat' or a group) on screen: whatever else was filling it gives way. On narrow screens every panel
 * is in the one group, so one filling the screen hides only the chat.
 */
export function uncover(l: Layout, leaf: string): Layout {
  if (!l.zoom || l.zoom === leaf || (!wide() && leaf !== 'chat' && l.zoom !== 'chat')) return l
  return { ...l, zoom: undefined }
}

/** Whether a chat's panels are on screen. */
export const panelsShown = (ws: Ws, session: string) => groupsOf(screenTree(ws, session)).length > 0

/** Whether a chat has any panels, on screen or put away. */
export const hasPanels = (ws: Ws, session: string) => groupsOf(shownTree(layoutOf(ws).tree, session)).length > 0

/** Whether a view is on screen beside a chat: its group's tab showing, with panels shown. */
export const viewShown = (ws: Ws, session: string, key: string) => groupsOf(screenTree(ws, session)).some((g) => activeOf(g) === key)

/** The view to focus once it's on screen, e.g. a terminal just opened. */
const [focusRequest, setFocusRequest] = createSignal<string | undefined>(undefined, { equals: false })
export { focusRequest, setFocusRequest }

/** Terminals asked for here but not yet in the server's list, so they aren't taken for closed. */
const pending = new Set<string>()

/**
 * Keeps a workspace's terminals and its panels in step: closed ones leave,
 * and new ones join the group last worked in, or a new panel under the chat.
 * New ones don't show hidden panels; whoever opened them can.
 */
export function placeTerminals(ws: Ws, ids: string[]): void {
  for (const id of ids) pending.delete(id)
  updateLayout(ws, (l) => {
    const live = new Set(ids)
    let tree = l.tree
    for (const v of viewsOf(tree)) if (v.kind === 'terminal' && !live.has(v.id) && !pending.has(v.id)) tree = removeView(tree, viewKey(v))
    const placed = new Set(viewsOf(tree).map(viewKey))
    const missing = ids.filter((id) => !placed.has(`terminal:${id}`)).map((id): View => ({ kind: 'terminal', id }))
    // Where the chat last opened here sees it.
    const session = l.recent?.[0] ?? ''
    for (const v of missing) {
      const placed = place(tree, session, v, focused(l, tree, session), 'bottom')
      // Not brought to the front of tabs already there, any chat's: it wasn't asked for here.
      const open = groupsOf(tree).some((g) => g.id === placed.group && g.views.length)
      tree = open ? addToGroup(tree, placed.group, v, false) : placed.tree
    }
    if (tree === l.tree) return l
    return { ...l, tree, zoom: viewsOf(tree).length ? l.zoom : 'chat' }
  })
}

/**
 * Opens a shell, or runs `command`, and shows it: in a group, beside a leaf,
 * or by default in the group last worked in (a new panel under the chat if there's none).
 * Rejects if the terminal couldn't be started, for the caller to say so.
 */
export async function openTerminal(ws: Ws, session: string, cwd: string, where?: { group: string } | { beside: string; edge: Edge }, command?: string): Promise<void> {
  const { id } = await api.createTerminal({ cwd, machine: ws.machine, command })
  pending.add(id)
  const view: View = { kind: 'terminal', id }
  updateLayout(ws, (l) => {
    // The server's list may have got here first and placed it already.
    const tree = removeView(l.tree, viewKey(view))
    const groups = groupsOf(shownTree(tree, session))
    const placed =
      where && 'beside' in where
        ? splitWith(tree, where.beside, where.edge, [view])
        : where && groups.some((g) => g.id === where.group)
          ? { tree: addToGroup(tree, where.group, view), group: where.group }
          : place(tree, session, view, focused(l, tree, session), 'bottom')
    return uncover({ ...l, tree: placed.tree, focus: placed.group }, placed.group)
  })
  setFocusRequest(viewKey(view))
}

/**
 * Shows a view that needs nothing started, e.g. a task: where it already is,
 * else in the group last worked in, else in a new panel beside the chat.
 */
export function openView(ws: Ws, view: View, from?: string): void {
  const key = viewKey(view)
  updateLayout(ws, (l) => {
    const at = groupOf(l.tree, key)
    const session = sessionOf(view) ?? ''
    const into = !at && from ? pickedInto(l.tree, session, from) : undefined
    if (from) picked.set(from, key)
    if (at) return uncover({ ...l, tree: setActive(l.tree, key), focus: at.id }, at.id)
    if (into) return uncover({ ...l, tree: addToGroup(l.tree, into, view), focus: into }, into)
    const placed = place(l.tree, session, view, focused(l, l.tree, session), 'right')
    return uncover({ ...l, tree: placed.tree, focus: placed.group }, placed.group)
  })
  setFocusRequest(key)
}

/** What was last opened from a view, e.g. a tree of files, by the view's key: the next goes where that is. */
const picked = new Map<string, string>()

/**
 * Where something picked in a view (`from`, by key), such as a file in a tree, goes: the panel the last one picked
 * there is in; else one the chat sees already showing files or a diff; else on top of the view itself. Never a new
 * split, and never in with terminals or anything else that's only there by chance.
 */
function pickedInto(tree: Node, session: string, from: string): string | undefined {
  const own = groupOf(tree, from)?.id
  const last = picked.get(from)
  const lastAt = last && groupOf(tree, last)?.id
  if (lastAt) return lastAt
  const files = groupsOf(shownTree(tree, session)).find((g) => g.id !== own && g.views.some((v) => v.kind === 'file' || v.kind === 'diff'))
  return files?.id ?? own
}

/**
 * Shows a file beside its chat: the tab it already has, gone to `line` again and in `mode` if given, or a new one,
 * where things picked in `from` go if it's opened from a view.
 */
export function openFile(ws: Ws, view: FileView, from?: string): void {
  const was = viewsOf(layoutOf(ws).tree).find((v): v is FileView => v.kind === 'file' && viewKey(v) === viewKey(view))
  if (was) updateLayout(ws, (l) => ({ ...l, tree: replaceView(l.tree, { ...was, line: view.line ?? was.line, mode: view.mode ?? was.mode, nav: (was.nav ?? 0) + 1 }) }))
  openView(ws, view, from)
}

/** Shows a chat's files, in `mode` if given: the tab they already have, switched to it, or a new one. */
export function openFiles(ws: Ws, view: FilesView): void {
  const was = viewsOf(layoutOf(ws).tree).find((v): v is FilesView => v.kind === 'files' && v.session === view.session)
  if (was && view.mode && was.mode !== view.mode) setFilesMode(ws, was, view.mode)
  openView(ws, view)
}

/** Switches a chat's files between all of them and only those changed. */
export function setFilesMode(ws: Ws, view: FilesView, mode: NonNullable<FilesView['mode']>): void {
  updateLayout(ws, (l) => ({ ...l, tree: replaceView(l.tree, { ...view, mode }) }))
}

/** Switches a file's tab between all of it, rendered if it's Markdown, and its diff. */
export function setFileMode(ws: Ws, view: FileView, mode: NonNullable<FileView['mode']>): void {
  updateLayout(ws, (l) => ({ ...l, tree: replaceView(l.tree, { ...view, mode }) }))
}

/**
 * Notes a chat being opened in a workspace. Other chats' tasks, plans and attachments stay, hidden,
 * for when they're opened again, unless they haven't been for a while. A panel filling the screen gives way: it was for
 * the chat before, and would hide this one.
 */
export function openedIn(ws: Ws, session: string): void {
  updateLayout(ws, (l) => {
    if (l.recent?.[0] === session) return { ...l, used: Date.now() }
    const recent = [session, ...(l.recent ?? []).filter((s) => s !== session)].slice(0, RECENT_CHATS)
    let tree = l.tree
    for (const v of viewsOf(tree)) if (sessionOf(v) && !recent.includes(sessionOf(v)!)) tree = removeView(tree, viewKey(v))
    return { ...l, tree, recent, used: Date.now(), zoom: l.zoom === 'chat' ? l.zoom : undefined }
  })
}

/**
 * Shows a port's preview: the tab it already has, navigated and reloaded, or
 * a new one with the other previews, else in the panel last worked in, else
 * in a new panel right of the chat. `session` is the chat it's opened from,
 * whose panels it goes in. Shows hidden panels: asking for a preview is
 * asking to see it.
 */
export function openPreview(ws: Ws, port: number, opts: { name?: string; path?: string; session?: string } = {}): void {
  updateLayout(ws, (l) => {
    const id = String(port)
    const found = viewsOf(l.tree).find((v): v is PreviewView => v.kind === 'preview' && v.id === id)
    if (found) {
      const view: PreviewView = { ...found, name: opts.name ?? found.name, path: opts.path ?? found.path, nav: (found.nav ?? 0) + 1 }
      return uncover({ ...l, tree: setActive(replaceView(l.tree, view), viewKey(view)) }, groupOf(l.tree, viewKey(view))!.id)
    }
    const view: View = { kind: 'preview', id, name: opts.name, path: opts.path }
    // Focus stays where it was.
    const session = opts.session ?? ''
    const placed = place(l.tree, session, view, focused(l, l.tree, session), 'right')
    return uncover({ ...l, tree: placed.tree }, placed.group)
  })
}

/** Notes where a preview's page has gone, without reloading it, so a reload comes back there. */
export function movePreview(ws: Ws, port: string, path: string): void {
  updateLayout(ws, (l) => {
    const found = viewsOf(l.tree).find((v): v is PreviewView => v.kind === 'preview' && v.id === port)
    return !found || found.path === path ? l : { ...l, tree: replaceView(l.tree, { ...found, path }) }
  })
}

/** Loads a preview again, wherever its page last was. */
export function reloadPreview(ws: Ws, view: PreviewView): void {
  updateLayout(ws, (l) => ({ ...l, tree: replaceView(l.tree, { ...view, nav: (view.nav ?? 0) + 1 }) }))
}

/**
 * Show or hide a chat's panels. Showing with nothing to show opens a shell, like any terminal panel; that rejects
 * if the shell couldn't be started.
 */
export async function togglePanels(ws: Ws, session: string, cwd: string): Promise<void> {
  if (panelsShown(ws, session)) return updateLayout(ws, (l) => ({ ...l, zoom: 'chat' }))
  const l = layoutOf(ws)
  const groups = groupsOf(shownTree(l.tree, session))
  if (!groups.length) return openTerminal(ws, session, cwd)
  updateLayout(ws, (l) => ({ ...l, zoom: undefined }))
  const g = groups.find((g) => g.id === l.focus) ?? groups[0]
  setFocusRequest(activeOf(g))
}
