import { For, Index, Show, createEffect, createMemo, createSignal, on, onCleanup, type Component } from 'solid-js'
import { Dynamic } from 'solid-js/web'
import { Check, CircleCheck, Copy, Ellipsis, GripVertical, Laptop, Loader2, Palette, Pencil, Plus, Server, SlidersHorizontal, Trash2, TriangleAlert, X, Zap } from '../icons'
import type { Machine, QuickAction } from '../../shared/protocol.ts'
import { api } from '../api.ts'
import { quickActions, saveQuickActions } from '../actions.ts'
import { machines } from '../machines.ts'
import { terminals } from '../terminals.ts'
import { Appearance, Theme } from './Appearance.tsx'
import { Button, Menu, inputClass, ltr, noteClass, plural, Dialog, DialogTitle } from './ui.tsx'

interface Section {
  id: string
  label: string
  icon: typeof Server
  view: Component
}

const SECTIONS: Section[] = [
  { id: 'theme', label: 'Theme', icon: Palette, view: Theme },
  { id: 'appearance', label: 'Appearance', icon: SlidersHorizontal, view: Appearance },
  { id: 'quick-actions', label: 'Quick actions', icon: Zap, view: QuickActions },
  { id: 'runners', label: 'Runners', icon: Server, view: Runners },
]

/** The section Settings is open at, if it's open. App shows it. */
const [openAt, setOpenAt] = createSignal<string>()
export const settingsOpen = openAt
export const openSettings = (section = SECTIONS[0].id) => setOpenAt(section)
export const closeSettings = () => setOpenAt()

/** Badger's settings in a modal: sections listed on the left, or across the top on narrow screens. */
export function Settings(props: { onClose: () => void; section?: string }) {
  const [section, setSection] = createSignal(props.section ?? SECTIONS[0].id)
  const current = () => SECTIONS.find((s) => s.id === section()) ?? SECTIONS[0]

  return (
    <Dialog label="Settings" onClose={props.onClose} size="sm:h-[min(42rem,90vh)] sm:max-w-3xl">
      <DialogTitle title="Settings" onClose={props.onClose} />
      <div class="flex min-h-0 flex-1 flex-col sm:flex-row">
        <nav class="flex shrink-0 gap-1 overflow-x-auto border-b border-line px-3 py-2 sm:w-48 sm:flex-col sm:border-r sm:border-b-0 sm:py-3">
          <For each={SECTIONS}>
            {(s) => (
              <button
                type="button"
                aria-current={s.id === section() ? 'page' : undefined}
                onClick={() => setSection(s.id)}
                class={`flex h-8 shrink-0 items-center gap-2 rounded-lg px-2.5 text-ui transition-colors pointer-coarse:h-10 ${
                  s.id === section() ? 'bg-surface text-fg' : 'text-fg-2 hover:bg-surface hover:text-fg'
                }`}
              >
                <s.icon class="size-4 text-fg-3" />
                {s.label}
              </button>
            )}
          </For>
        </nav>
        <div class="min-h-0 flex-1 overflow-y-auto px-4 py-5 sm:px-6">
          <Dynamic component={current().view} />
        </div>
      </div>
    </Dialog>
  )
}

/** The prompts in the composer's quick actions menu: edited in place, dragged into order, removed and added. */
function QuickActions() {
  const [error, setError] = createSignal<string>()
  const [draft, setDraft] = createSignal<QuickAction>()

  const [adding, setAdding] = createSignal(false)

  /** Says whether it saved; if not, the error says why. */
  const save = (actions: QuickAction[]) => {
    setError()
    return saveQuickActions(actions).then(
      () => true,
      (e: Error) => (setError(`Couldn’t save quick actions: ${e.message}`), false),
    )
  }
  const edit = (i: number, field: keyof QuickAction, el: HTMLInputElement | HTMLTextAreaElement) => {
    const list = quickActions()
    if (!list[i]) return
    const value = el.value.trim()
    // Emptied, it goes back to what it was: removing it is the bin's job.
    if (!value) el.value = list[i][field]
    if (!value || value === list[i][field]) return
    void save(list.map((a, j) => (j === i ? { ...a, [field]: value } : a)))
  }
  // Fields save on change, which closing Settings with one focused, e.g. with Escape, never fires.
  let focused: { i: number; field: keyof QuickAction; el: HTMLInputElement | HTMLTextAreaElement } | undefined
  onCleanup(() => focused && edit(focused.i, focused.field, focused.el))
  const field = (i: number, name: keyof QuickAction) => ({
    onFocus: (e: FocusEvent) => (focused = { i, field: name, el: e.currentTarget as HTMLInputElement }),
    onBlur: () => (focused = undefined),
    onChange: (e: Event) => edit(i, name, e.currentTarget as HTMLInputElement),
  })
  /**
   * The row picked up by its handle: how far it's been carried, where it would land among the others, and the line
   * that shows where, in px from the top of the list. The other rows stay put until it's let go.
   */
  const [drag, setDrag] = createSignal<{ from: number; to: number; dy: number; hole: { top: number; height: number }; line?: number }>()
  const moved = (list: QuickAction[], from: number, to: number) => {
    const out = [...list]
    out.splice(to, 0, ...out.splice(from, 1))
    return out
  }
  const rows: HTMLDivElement[] = []
  // With pointer events rather than HTML drag and drop, which touch screens don't do.
  const startDrag = (from: number, e: PointerEvent) => {
    if (e.button !== 0) return
    e.preventDefault()
    const handle = e.currentTarget as HTMLElement
    handle.setPointerCapture(e.pointerId)
    // Measured once, as nothing else moves: each row's middle, and the edges between rows where the line can go.
    const list = rows.slice(0, quickActions().length)
    const middles = list.map((r) => {
      const box = r.getBoundingClientRect()
      return box.top + box.height / 2
    })
    const edges = [...list.map((r) => r.offsetTop), list[list.length - 1].offsetTop + list[list.length - 1].offsetHeight]
    const startY = e.clientY
    // What it was dragged in: changed meanwhile, e.g. from another tab, `from` may no longer be this row, so it's not moved.
    const start = quickActions()
    // The slot it was lifted from stays open, shown as a hole, so nothing moves until it's dropped.
    const hole = { top: edges[from], height: edges[from + 1] - edges[from] }
    setDrag({ from, to: from, dy: 0, hole })
    const onMove = (m: PointerEvent) => {
      const dy = m.clientY - startY
      // Where it lands is past however many of the others' middles its own middle has gone below.
      const to = middles.filter((y, j) => j !== from && y < middles[from] + dy).length
      // Back where it came from needs no line. Otherwise it's at the edge above the row it'd land before.
      setDrag({ from, to, dy, hole, line: to === from ? undefined : edges[to < from ? to : to + 1] })
    }
    const onUp = () => {
      const d = drag()
      if (d && d.to !== d.from && quickActions() === start) void save(moved(start, d.from, d.to))
    }
    // Capture ends however the drag does: let go, cancelled, or the handle gone with its row.
    const onEnd = () => {
      handle.removeEventListener('pointermove', onMove)
      handle.removeEventListener('pointerup', onUp)
      handle.removeEventListener('lostpointercapture', onEnd)
      setDrag()
    }
    handle.addEventListener('pointermove', onMove)
    handle.addEventListener('pointerup', onUp)
    handle.addEventListener('lostpointercapture', onEnd)
  }
  /** Without a pointer: the arrow keys on a handle move its row, which keeps the focus. */
  const moveByKey = (i: number, e: KeyboardEvent) => {
    const to = e.key === 'ArrowUp' ? i - 1 : e.key === 'ArrowDown' ? i + 1 : -1
    if (to < 0 || to >= quickActions().length) return
    e.preventDefault()
    void save(moved(quickActions(), i, to))
    rows[to]?.querySelector('button')?.focus()
  }
  const add = async () => {
    const d = draft()
    if (adding() || !d?.label.trim() || !d.prompt.trim()) return
    setAdding(true)
    // What was typed stays in the form if it couldn't be saved.
    if (await save([...quickActions(), { label: d.label.trim(), prompt: d.prompt.trim() }])) setDraft()
    setAdding(false)
  }

  const iconButton =
    'grid size-7 shrink-0 place-items-center rounded-button-md text-fg-3 transition-colors hover:bg-surface hover:text-fg disabled:pointer-events-none disabled:opacity-30 pointer-coarse:size-9'

  return (
    <div>
      <div class="flex items-start gap-4">
        <div class="min-w-0 flex-1">
          <h3 class="text-sm font-medium text-fg">Quick actions</h3>
          <p class="mt-1 text-ui leading-relaxed text-fg-2">
            Prompts in the composer’s <Zap class="inline size-3.5 align-[-2px]" /> menu, sent as if you’d typed them. The same on every device.
          </p>
        </div>
        <Button primary disabled={!!draft()} onClick={() => setDraft({ label: '', prompt: '' })} class="flex shrink-0 items-center gap-1.5 pointer-coarse:h-10">
          <Plus class="size-3.5" />
          Add
        </Button>
      </div>

      <Show when={error()}>
        <p class="mt-4 flex items-start gap-2 rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-xs text-danger">
          <TriangleAlert class="mt-px size-3.5 shrink-0" />
          <span class="min-w-0 flex-1">{error()}</span>
          <button type="button" title="Dismiss" onClick={() => setError()} class="shrink-0 opacity-70 hover:opacity-100">
            <X class="size-3.5" />
          </button>
        </p>
      </Show>

      <div class={`relative mt-5 divide-y divide-line rounded-xl border border-line ${drag() ? 'select-none' : ''}`}>
        {/* By position, so a field being edited stays put while the list is replaced. */}
        <Index each={quickActions()}>
          {(a, i) => (
            <div
              ref={(el) => (rows[i] = el)}
              style={drag()?.from === i ? { transform: `translateY(${drag()!.dy}px)` } : undefined}
              class={`flex items-start gap-1 py-3 pr-3 pl-1 sm:pr-4 ${
                drag()?.from === i ? 'relative z-10 rounded-xl bg-bg shadow-lg ring-1 ring-edge' : ''
              }`}
            >
              <button
                type="button"
                title="Drag to reorder"
                aria-label={`Reorder ${a().label}: up and down arrow keys`}
                onPointerDown={(e) => startDrag(i, e)}
                onKeyDown={(e) => moveByKey(i, e)}
                class={`${iconButton} touch-none ${drag() ? 'cursor-grabbing' : 'cursor-grab'}`}
              >
                <GripVertical class="size-3.5" />
              </button>
              <div class="min-w-0 flex-1 space-y-1.5">
                <input value={a().label} aria-label="Label" {...field(i, 'label')} class={`${inputClass} h-7 px-2 font-medium`} />
                <textarea rows={1} value={a().prompt} aria-label="Prompt" {...field(i, 'prompt')} class={`${noteClass} px-2 text-fg-2`} />
              </div>
              <button type="button" title="Remove" onClick={() => void save(quickActions().filter((_, j) => j !== i))} class={`${iconButton} hover:text-danger`}>
                <Trash2 class="size-3.5" />
              </button>
            </div>
          )}
        </Index>
        <Show when={drag()}>
          {(d) => (
            <>
              <div class="pointer-events-none absolute inset-x-1.5 rounded-lg bg-surface" style={{ top: `${d().hole.top + 4}px`, height: `${d().hole.height - 8}px` }} />
              <Show when={d().line !== undefined}>
                <div class="pointer-events-none absolute inset-x-1.5 z-20 h-0.5 -translate-y-1/2 rounded-full bg-primary" style={{ top: `${d().line}px` }} />
              </Show>
            </>
          )}
        </Show>
        <Show when={draft()}>
          {(d) => (
            <form
              class="space-y-1.5 px-3 py-3 sm:px-4"
              onSubmit={(e) => {
                e.preventDefault()
                void add()
              }}
              onKeyDown={(e) => {
                if (e.key !== 'Escape') return
                e.preventDefault()
                e.stopPropagation()
                setDraft()
              }}
            >
              <input
                ref={(el) => queueMicrotask(() => el.focus())}
                value={d().label}
                placeholder="Label, e.g. Write tests"
                aria-label="Label"
                onInput={(e) => setDraft({ ...d(), label: e.currentTarget.value })}
                class={`${inputClass} h-7 px-2 font-medium`}
              />
              <textarea
                rows={1}
                value={d().prompt}
                placeholder="The prompt it sends"
                aria-label="Prompt"
                onInput={(e) => setDraft({ ...d(), prompt: e.currentTarget.value })}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void add()
                }}
                class={`${noteClass} px-2`}
              />
              <div class="flex justify-end gap-2 pt-1">
                <Button type="button" onClick={() => setDraft()} class="pointer-coarse:h-10">
                  Cancel
                </Button>
                <Button primary type="submit" disabled={adding() || !d().label.trim() || !d().prompt.trim()} class="pointer-coarse:h-10">
                  Add quick action
                </Button>
              </div>
            </form>
          )}
        </Show>
        <Show when={!quickActions().length && !draft()}>
          <p class="px-4 py-6 text-center text-ui text-fg-3">No quick actions yet.</p>
        </Show>
      </div>
    </div>
  )
}

/** A token just issued, shown with the command to run until its runner connects. */
interface Setup {
  machine: Machine
  token: string
  /** Seen in the list, so its leaving it means it was removed. */
  listed: boolean
  /** Seen offline since the token was issued: connecting after that is with the new token. */
  sawOffline: boolean
  connected: boolean
}

/** What a runner's menu asks to confirm. */
type Action = 'token' | 'remove' | 'terminals'

const failed: Record<Action, string> = { token: 'make a new token for', remove: 'remove', terminals: 'restart the terminals on' }

function Runners() {
  // Runners connect where this page is; in development Vite passes /runner on to the server.
  const hubUrl = location.origin

  const [error, setError] = createSignal<string>()
  const [adding, setAdding] = createSignal(false)
  const [setup, setSetup] = createSignal<Setup>()
  const [confirming, setConfirming] = createSignal<{ id: string; action: Action }>()
  const [acting, setActing] = createSignal(false)
  const [renaming, setRenaming] = createSignal<string>()
  const [copied, setCopied] = createSignal(false)
  const [now, setNow] = createSignal(Date.now())
  const tick = setInterval(() => setNow(Date.now()), 30_000)
  let doneTimer: ReturnType<typeof setTimeout> | undefined
  let copiedTimer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => {
    clearInterval(tick)
    clearTimeout(doneTimer)
    clearTimeout(copiedTimer)
  })

  /** The hub's own first; a runner just added is shown before the list catches up with it. */
  const rows = createMemo(() => {
    const list = [...machines()].sort((a, b) => Number(b.local) - Number(a.local))
    const s = setup()
    return s && !s.listed && !list.some((m) => m.id === s.machine.id) ? [...list, s.machine] : list
  })
  // By id, so a row (and a name being edited in it) outlives the list being replaced on every change.
  const ids = createMemo(() => rows().map((m) => m.id), [], { equals: (a, b) => a.length === b.length && a.every((id, i) => id === b[i]) })
  const find = (id: string) => rows().find((m) => m.id === id)

  createEffect(
    on(machines, (list) => {
      const s = setup()
      if (!s || s.connected) return
      const m = list.find((m) => m.id === s.machine.id)
      if (!m) {
        if (s.listed) setSetup()
      } else if (!m.online) {
        if (!s.listed || !s.sawOffline) setSetup({ ...s, listed: true, sawOffline: true })
      } else if (s.sawOffline) {
        setSetup({ ...s, listed: true, connected: true })
        doneTimer = setTimeout(() => setSetup(), 6000)
      } else if (!s.listed) setSetup({ ...s, listed: true })
    }),
  )

  const issue = (r: { machine: Machine; token: string }) => {
    clearTimeout(doneTimer)
    setCopied(false)
    setSetup({
      machine: r.machine,
      token: r.token,
      listed: machines().some((m) => m.id === r.machine.id),
      sawOffline: !r.machine.online,
      connected: false,
    })
  }

  const add = () => {
    setAdding(true)
    setError()
    setConfirming()
    api
      .addMachine()
      .then(issue, (e: Error) => setError(`Couldn’t add a runner: ${e.message}`))
      .finally(() => setAdding(false))
  }

  const rename = (m: Machine, name: string) => {
    // Enter, then the blur as the box goes away, would both get here.
    if (renaming() !== m.id) return
    setRenaming()
    name = name.trim()
    if (!name || name === m.name) return
    setError()
    api.renameMachine(m.id, name).catch((e: Error) => setError(`Couldn’t rename ${m.name}: ${e.message}`))
  }

  const act = async () => {
    const c = confirming()
    const m = c && find(c.id)
    if (!c || !m || acting()) return
    setActing(true)
    setError()
    try {
      if (c.action === 'token') issue(await api.resetMachineToken(m.id))
      else if (c.action === 'terminals') await api.restartTerminalHost(m.id)
      else {
        await api.removeMachine(m.id)
        if (setup()?.machine.id === m.id) setSetup()
      }
      setConfirming()
    } catch (e) {
      setError(`Couldn’t ${failed[c.action]} ${m.name}: ${(e as Error).message}`)
    } finally {
      setActing(false)
    }
  }

  const command = (token: string) => `pnpm remote --hub ${hubUrl} --token ${token}`

  const copy = async (text: string, box: HTMLElement) => {
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      // Without https there's no clipboard API: select it, which also leaves it ready to copy by hand.
      getSelection()?.selectAllChildren(box)
      if (!document.execCommand('copy')) return
    }
    setCopied(true)
    clearTimeout(copiedTimer)
    copiedTimer = setTimeout(() => setCopied(false), 2000)
  }

  const status = (m: Machine) =>
    m.online
      ? m.running
        ? `Online · ${plural(m.running, 'chat')} running`
        : 'Online'
      : m.lastSeen
        ? `Last seen ${ago(now() - m.lastSeen)}`
        : 'Waiting to connect…'

  /** Its menu: restarting terminals needs it online, and the hub's own has no token and can't be removed. */
  const actions = (m: Machine): { action: Action; label: string; description?: string; tone?: 'danger' }[] => [
    ...(m.online ? [{ action: 'terminals' as const, label: 'Restart terminals…', description: 'Close them all and start the process they run in again' }] : []),
    ...(m.local
      ? []
      : [
          { action: 'token' as const, label: 'New token…', description: 'Get a command to connect it again' },
          { action: 'remove' as const, label: 'Remove…', tone: 'danger' as const },
        ]),
  ]
  const terminalsOn = (m: Machine) => terminals().filter((t) => t.machine === m.id).length

  const dot = (m: Machine) => (m.error ? 'bg-danger' : m.online ? 'bg-ok' : 'bg-fg-3')
  const isLaptop = (m: Machine) => m.platform === 'darwin' || m.platform === 'win32'

  return (
    <div>
      <div class="flex items-start gap-4">
        <div class="min-w-0 flex-1">
          <h3 class="text-sm font-medium text-fg">Runners</h3>
          <p class="mt-1 text-ui leading-relaxed text-fg-2">
            Chats run on the runner they started on, next to its files. Other machines connect with{' '}
            <code class="rounded-sm bg-surface px-1 font-mono text-xs">pnpm remote</code> from a Badger checkout. While a runner is offline, its chats can be read but
            not run.
          </p>
        </div>
        <Button primary disabled={adding()} onClick={add} class="flex shrink-0 items-center gap-1.5 pointer-coarse:h-10">
          <Show when={adding()} fallback={<Plus class="size-3.5" />}>
            <Loader2 class="size-3.5 animate-spin" />
          </Show>
          Add runner
        </Button>
      </div>

      <Show when={error()}>
        <p class="mt-4 flex items-start gap-2 rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-xs text-danger">
          <TriangleAlert class="mt-px size-3.5 shrink-0" />
          <span class="min-w-0 flex-1">{error()}</span>
          <button type="button" title="Dismiss" onClick={() => setError()} class="shrink-0 opacity-70 hover:opacity-100">
            <X class="size-3.5" />
          </button>
        </p>
      </Show>

      <div class="mt-5 divide-y divide-line rounded-xl border border-line">
        <For each={ids()}>
          {(id) => (
            <Show when={find(id)}>
              {(m) => (
                <div class="px-3 py-3 sm:px-4">
                  <div class="flex items-center gap-3">
                    <div class="relative shrink-0 text-fg-3" title={m().online ? 'Online' : 'Offline'}>
                      <Show when={isLaptop(m())} fallback={<Server class="size-5" />}>
                        <Laptop class="size-5" />
                      </Show>
                      <span class={`absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2 ring-bg ${dot(m())}`} />
                    </div>

                    <div class="min-w-0 flex-1">
                      <div class="flex min-w-0 items-center gap-2">
                        <Show
                          when={renaming() === id}
                          fallback={
                            <button
                              type="button"
                              title="Rename"
                              onClick={() => setRenaming(id)}
                              class="group flex min-w-0 items-center gap-1.5 rounded-sm text-left text-ui font-medium text-fg"
                            >
                              <span class="truncate">{m().name}</span>
                              <Pencil class="size-3 shrink-0 text-fg-3 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100 pointer-coarse:opacity-100" />
                            </button>
                          }
                        >
                          <input
                            ref={(el) =>
                              queueMicrotask(() => {
                                el.focus()
                                el.select()
                              })
                            }
                            value={m().name}
                            aria-label="Runner name"
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') rename(m(), e.currentTarget.value)
                              if (e.key === 'Escape') {
                                e.preventDefault()
                                setRenaming()
                              }
                            }}
                            onBlur={(e) => rename(m(), e.currentTarget.value)}
                            class={`${inputClass} h-7 max-w-64 px-2`}
                          />
                        </Show>
                        <Show when={m().local}>
                          <span class="shrink-0 rounded-full border border-edge px-1.5 text-[10px] leading-4 text-fg-3">This hub</span>
                        </Show>
                      </div>
                      <div class="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-fg-3">
                        <Show when={m().hostname || m().workspaceDir} fallback={<span>Not connected yet</span>}>
                          <Show when={m().hostname && m().hostname !== m().name}>
                            <span class="shrink-0">{m().hostname}</span>
                          </Show>
                          <Show when={m().hostname && m().hostname !== m().name && m().workspaceDir}>
                            <span class="shrink-0">·</span>
                          </Show>
                          <Show when={m().workspaceDir}>
                            <span class="min-w-0 truncate text-left font-mono text-meta [direction:rtl]" title="Where its new chats start">
                              {ltr(m().workspaceDir!)}
                            </span>
                          </Show>
                        </Show>
                      </div>
                      {/* Narrow screens have no room beside the name. */}
                      <div class="mt-0.5 text-xs text-fg-3 sm:hidden">{status(m())}</div>
                    </div>

                    <span class="hidden shrink-0 text-right text-xs text-fg-3 sm:block">{status(m())}</span>

                    <Show when={actions(m()).length} fallback={<span class="w-7 shrink-0 pointer-coarse:w-9" />}>
                      <Menu
                        title="More"
                        placement="bottom"
                        class="right-0 left-auto! w-64"
                        items={actions(m())}
                        onPick={(i) => setConfirming({ id, action: actions(m())[i].action })}
                        triggerClass={(open) =>
                          `grid size-7 shrink-0 place-items-center rounded-button-md transition-colors hover:bg-surface hover:text-fg pointer-coarse:size-9 ${
                            open ? 'bg-surface text-fg' : 'text-fg-3'
                          }`
                        }
                        trigger={() => <Ellipsis class="size-4" />}
                      />
                    </Show>
                  </div>

                  <Show when={m().error}>
                    <p class="mt-2 ml-8 flex items-start gap-1.5 text-xs text-danger">
                      <TriangleAlert class="mt-px size-3.5 shrink-0" />
                      {m().error}
                    </p>
                  </Show>

                  <Show when={m().online && m().terminalsStale}>
                    <p class="mt-2 ml-8 flex items-start gap-1.5 text-xs text-fg-2">
                      <TriangleAlert class="mt-px size-3.5 shrink-0 text-accent" />
                      <span class="min-w-0">
                        Its terminals run in a process from another version of Badger, which works differently, until they’re restarted.{' '}
                        <button type="button" onClick={() => setConfirming({ id, action: 'terminals' })} class="text-fg underline underline-offset-2">
                          Restart terminals…
                        </button>
                      </span>
                    </p>
                  </Show>

                  {/* Restarting terminals needs the machine online. */}
                  <Show when={confirming()?.id === id && (confirming()!.action !== 'terminals' || m().online) && confirming()}>
                    {(c) => (
                      <div
                        class="mt-3 rounded-lg border border-edge bg-surface/50 p-3 sm:ml-8"
                        onKeyDown={(e) => {
                          if (e.key !== 'Escape') return
                          e.preventDefault()
                          setConfirming()
                        }}
                      >
                        <p class="text-ui font-medium text-fg">
                          {c().action === 'token'
                            ? `Make a new token for ${m().name}?`
                            : c().action === 'terminals'
                              ? `Restart the terminals on ${m().name}?`
                              : `Remove ${m().name}?`}
                        </p>
                        <p class="mt-1 text-xs leading-relaxed text-fg-2">
                          {c().action === 'token'
                            ? 'Its old token stops working at once, so its runner disconnects until it’s restarted with the new command. Its chats stay.'
                            : c().action === 'terminals'
                              ? `${terminalsOn(m()) ? `Closes ${plural(terminalsOn(m()), 'terminal')} and everything started in ${terminalsOn(m()) === 1 ? 'it' : 'them'}, then starts` : 'Starts'} the process terminals run in again, on the code Badger runs now. Use it when they misbehave or after updating Badger.`
                              : 'It’s disconnected and its token stops working. Its chats stay readable but can never run again: adding the machine again makes a new runner.'}
                        </p>
                        <div class="mt-3 flex justify-end gap-2">
                          <Button ref={(el) => queueMicrotask(() => el.focus())} onClick={() => setConfirming()} class="pointer-coarse:h-10">
                            Cancel
                          </Button>
                          <Show
                            when={c().action === 'remove'}
                            fallback={
                              <Button primary disabled={acting()} onClick={act} class="flex items-center gap-1.5 pointer-coarse:h-10">
                                <Show when={acting()}>
                                  <Loader2 class="size-3.5 animate-spin" />
                                </Show>
                                {c().action === 'terminals' ? 'Restart terminals' : 'Make new token'}
                              </Button>
                            }
                          >
                            <button
                              type="button"
                              onClick={act}
                              class="h-8 rounded-button-lg bg-danger px-3 shadow-(--shadow-control) text-ui font-medium text-bg transition-colors hover:bg-danger/85 disabled:pointer-events-none disabled:opacity-40 pointer-coarse:h-10"
                            >
                              Remove runner
                            </button>
                          </Show>
                        </div>
                      </div>
                    )}
                  </Show>

                  <Show when={setup()?.machine.id === id && setup()}>
                    {(s) => {
                      let box!: HTMLElement
                      return (
                        <div ref={(el) => queueMicrotask(() => el.scrollIntoView({ block: 'nearest', behavior: 'smooth' }))} class="mt-3 sm:ml-8">
                          <div class="rounded-lg border border-edge p-3">
                            <Show
                              when={!s().connected}
                              fallback={
                                <p class="flex items-center gap-2 text-ui text-fg">
                                  <CircleCheck class="size-4 shrink-0 text-ok" />
                                  <span class="min-w-0">
                                    Connected as <span class="font-medium">{m().name}</span>
                                  </span>
                                </p>
                              }
                            >
                              <p class="text-ui text-fg">Run this in a Badger checkout on the other machine.</p>
                              <p class="mt-0.5 text-xs text-fg-3">
                                Add <code class="font-mono text-meta text-fg-2">--workspace ~/code</code> to choose where its new chats start.
                              </p>
                              <div class="mt-2.5 flex items-start gap-2 rounded-lg bg-surface py-1.5 pr-1.5 pl-3">
                                <code ref={box} class="min-w-0 flex-1 py-1 font-mono text-xs leading-relaxed break-all text-fg select-all">
                                  {command(s().token)}
                                </code>
                                <button
                                  type="button"
                                  onClick={() => copy(command(s().token), box)}
                                  class="flex h-7 shrink-0 items-center gap-1.5 rounded-button-md border border-button-edge shadow-(--shadow-control) bg-bg px-2 text-xs text-fg-2 transition-colors hover:text-fg disabled:opacity-40 pointer-coarse:h-9"
                                >
                                  <Show when={copied()} fallback={<Copy class="size-3.5" />}>
                                    <Check class="size-3.5 text-ok" />
                                  </Show>
                                  {copied() ? 'Copied' : 'Copy'}
                                </button>
                              </div>
                              <p class="mt-2 text-xs text-fg-3">The token is shown only now. If it’s lost, make a new one from the runner’s ⋯ menu.</p>
                              <p class="mt-3 flex items-center gap-2 text-xs text-fg-2">
                                <Loader2 class="size-3.5 shrink-0 animate-spin text-fg-3" />
                                Waiting for it to connect…
                              </p>
                            </Show>
                          </div>
                          <Show when={!s().connected}>
                            <p class="mt-2 text-meta leading-relaxed text-fg-3">
                              Behind an auth proxy, let <code class="font-mono">/runner</code> through without a login: the token is the runner’s auth.
                            </p>
                          </Show>
                        </div>
                      )
                    }}
                  </Show>
                </div>
              )}
            </Show>
          )}
        </For>
        <Show when={!rows().length}>
          <p class="px-4 py-6 text-center text-ui text-fg-3">Loading runners…</p>
        </Show>
      </div>
    </div>
  )
}

function ago(ms: number): string {
  if (ms < 60_000) return 'just now'
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m ago`
  if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)}h ago`
  return `${Math.round(ms / 86_400_000)}d ago`
}
