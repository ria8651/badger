import { For, Index, Match, Show, Switch, children, createContext, createEffect, createMemo, createSignal, on, onCleanup, useContext, type JSX } from 'solid-js'
import { resolvePath, useOpenFile } from '../fileLinks.ts'
import { PathLink } from './PathLink.tsx'
import { highlightWhenSeen, highlighted, languageOf } from '../highlight.ts'
import { Check, ChevronRight, CircleAlert, Loader2, Shield, Webhook } from '../icons'
import type { Task } from '../tasks.ts'
import { terminalLabel, toolTerminal } from '../terminals.ts'
import { BASH_KEEP, useChecking } from '../useChat.ts'
import { viewImages } from './ImageViewer.tsx'
import { Markdown } from './Markdown.tsx'
import { duration } from '../transcript/model.ts'
import { compact } from './ui.tsx'

export interface ToolResult {
  content: unknown
  isError: boolean
  /** The SDK's structured version of the result (`tool_use_result`), on live messages only. */
  structured?: unknown
  /** When it came back, in ms. */
  at?: number
}

/** What Claude Code added to the context about a call: the skill it loaded, and what hooks that ran after it said. */
export interface ToolContext {
  /** A Skill call's instructions, as Claude was given them. */
  skill?: string
  hooks: { hook?: string; text: string }[]
  errors: { hook?: string; command?: string; error: string }[]
}

/** How Claude Code answers a call the user stopped. */
const INTERRUPTED = "The user doesn't want to proceed with this tool use"

const interrupted = (result?: ToolResult) => !!result?.isError && resultText(result.content).startsWith(INTERRUPTED)

/** The tools a ToolSearch call loaded, from its result, or else what it asked for. */
function loadedTools(input: Input, result?: ToolResult): string[] {
  const content = result?.content
  const loaded = Array.isArray(content) ? content.filter((b) => b?.type === 'tool_reference' && b.tool_name).map((b) => String(b.tool_name)) : []
  if (loaded.length) return loaded
  const query = str(input.query)
  return query.startsWith('select:') ? query.slice(7).split(',').map((t) => t.trim()).filter(Boolean) : []
}

/** A skill's instructions as Claude Code hands them over: where the skill lives, then its text. */
export function splitSkill(text: string): { dir?: string; body: string } {
  const m = text.match(/^Base directory for this skill: (.*)\n+/)
  return m ? { dir: m[1], body: text.slice(m[0].length) } : { body: text }
}

type Input = Record<string, unknown>

const str = (v: unknown) => (typeof v === 'string' ? v : '')

/** Path shown relative to the session's working directory when inside it. */
export function relPath(path: string, cwd?: string): string {
  if (cwd && path.startsWith(cwd + '/')) return path.slice(cwd.length + 1)
  return path
}

/** Display name: Badger's own board tools read as actions, other MCP tools as "server: tool". */
export function toolLabel(name: string): string {
  if (name === 'ToolSearch') return 'Load tools'
  const mcp = name.match(/^mcp__(.+?)__(.+)$/)
  if (!mcp) return name
  const action = mcp[2].replace(/_/g, ' ')
  return mcp[1] === 'badger' ? action[0].toUpperCase() + action.slice(1) : `${mcp[1]}: ${action}`
}

/** One-line description of a tool call for its collapsed header. */
export function toolSummary(name: string, input: Input, cwd?: string): string {
  switch (name) {
    case 'mcp__badger__create_card':
      return str(input.title)
    case 'mcp__badger__update_card': {
      const fields = ['title', 'description', 'status'].filter((k) => input[k] !== undefined)
      return `#${input.id}` + (input.status ? ` → ${input.status}` : fields.length ? ` ${fields.join(', ')}` : '')
    }
    case 'mcp__badger__get_card':
      return input.id === undefined ? 'This chat’s card' : `#${input.id}`
    case 'mcp__badger__link_chat':
    case 'mcp__badger__delete_card':
      return `#${input.id}`
    case 'mcp__badger__list_cards':
      return str(input.status)
    case 'mcp__badger__merge_worktree':
      return ''
    case 'mcp__terminals__read_terminal':
    case 'mcp__terminals__restart_terminal':
    case 'mcp__terminals__stop_terminal':
    case 'mcp__terminals__send_input': {
      // By what it's called, as the terminals panel shows it; a closed one only has its id left.
      const t = toolTerminal(input.id)
      return [t ? terminalLabel(t) : str(input.id), input.text ? JSON.stringify(input.text) : ''].filter(Boolean).join(' ')
    }
    case 'mcp__terminals__start_terminal':
      return str(input.name) || str(input.command)
    case 'Bash':
      return str(input.description) || str(input.command)
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return relPath(str(input.file_path) || str(input.notebook_path), cwd)
    case 'Glob':
    case 'Grep':
      return str(input.pattern) + (input.path ? ` in ${relPath(str(input.path), cwd)}` : '')
    case 'WebFetch':
      return str(input.url)
    case 'WebSearch':
      return str(input.query)
    case 'Task':
    case 'Agent':
      return str(input.description)
    case 'SendMessage':
      return str(input.to)
    case 'TodoWrite':
      return 'Update todos'
    case 'Skill':
      return [str(input.skill), str(input.args)].filter(Boolean).join(' ')
    case 'ToolSearch':
      return loadedTools(input).join(', ') || str(input.query)
    default: {
      const first = Object.values(input).find((v) => typeof v === 'string')
      // Preview tools say which page.
      const port = typeof input.port === 'number' ? `:${input.port}` : ''
      return [port, typeof first === 'string' ? first : ''].filter(Boolean).join(' ')
    }
  }
}

export function resultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((b) => (b?.type === 'text' ? b.text : b?.type === 'image' ? '[image]' : b?.type === 'tool_reference' ? b.tool_name : ''))
      .filter(Boolean)
      .join('\n')
  }
  return content == null ? '' : JSON.stringify(content, null, 2)
}

/** Images in a tool's result, e.g. a screenshot Claude read, as URLs to show. */
export function resultImages(content: unknown): string[] {
  if (!Array.isArray(content)) return []
  return content.flatMap((b) => {
    if (b?.type !== 'image') return []
    // History's images are served at a URL; live ones arrive inline.
    if (b.source?.type === 'url') return [b.source.url]
    return b.source?.type === 'base64' ? [`data:${b.source.media_type};base64,${b.source.data}`] : []
  })
}

const sameUrls = (a: string[], b: string[]) => a.length === b.length && a.every((url, i) => url === b[i])

/** What Claude saw: the images it was shown, small, each opening full size. */
function ResultImages(props: { urls: string[]; class: string }) {
  return (
    <div class="flex flex-wrap gap-2">
      <For each={props.urls}>
        {(url, i) => (
          <button type="button" title="View image" class="max-w-full cursor-zoom-in" onClick={() => viewImages(props.urls, i())}>
            <img src={url} alt="" loading="lazy" class={`block w-auto rounded-lg border border-line ${props.class}`} />
          </button>
        )}
      </For>
    </div>
  )
}

export interface Question {
  question: string
  header: string
  multiSelect: boolean
  options: { label: string; description: string; preview?: string }[]
}

/**
 * The answers to an AskUserQuestion call. Reloaded transcripts only have the text
 * Claude saw, `"question"="answer", …`, so that's split on the questions it asked.
 */
function questionAnswers(questions: Question[], result: ToolResult): (string | undefined)[] | undefined {
  const structured = (result.structured as { answers?: Record<string, string> } | undefined)?.answers
  if (structured) return questions.map((q) => structured[q.question])
  const text = resultText(result.content)
  const starts = questions.map((q) => {
    const at = text.indexOf(`"${q.question}"="`)
    return at < 0 ? -1 : at + q.question.length + 4
  })
  if (starts.every((s) => s < 0)) return undefined
  return starts.map((start, i) => {
    if (start < 0) return undefined
    const next = starts.slice(i + 1).find((s) => s >= 0)
    const end = next === undefined ? text.indexOf('".', start) : text.lastIndexOf('", "', next)
    return text.slice(start, end < start ? undefined : end)
  })
}

/** What the user answered, laid out like the questions were. */
function Answers(props: { questions: Question[]; answers: (string | undefined)[] }) {
  return (
    <div class="my-3 space-y-2.5 border-l-2 border-line pl-4 text-ui">
      <For each={props.questions}>
        {(q, i) => (
          <div>
            <div class="text-fg-3 whitespace-pre-wrap">{q.question}</div>
            <div class="mt-0.5 whitespace-pre-wrap text-fg">{props.answers[i()] ?? '—'}</div>
          </div>
        )}
      </For>
    </div>
  )
}

export function ToolInput(props: {
  name: string
  input: Input
  /** Still being written: code follows its newest line, highlighted as that catches up. */
  live?: boolean
}) {
  const Code = (p: { text: string; lang?: string }) =>
    props.live ? <LiveOutput text={p.text} lang={p.lang} class="max-h-96" /> : <Pre text={p.text} lang={p.lang} />
  // Still arriving, without the quotes and brackets that close it as far as it's got: they'd sit after each character
  // that arrives, so the text wouldn't only grow, and its highlighting would start over every time.
  const json = () => {
    const text = JSON.stringify(props.input, null, 2)
    return props.live ? text.replace(/[\s"\]}]+$/, '') : text
  }
  return (
    <Switch fallback={<Code text={json()} lang="json" />}>
      <Match when={props.name === 'Bash'}>
        <Code text={str(props.input.command)} lang="shellscript" />
      </Match>
      <Match when={props.name === 'Edit'}>
        <Diff
          before={str(props.input.old_string)}
          after={props.live && props.input.new_string === undefined ? undefined : str(props.input.new_string)}
          lang={languageOf(str(props.input.file_path))}
          live={props.live}
        />
      </Match>
      <Match when={props.name === 'Write'}>
        <Code text={str(props.input.content)} lang={languageOf(str(props.input.file_path))} />
      </Match>
      <Match when={props.name === 'SendMessage' && typeof props.input.message === 'string'}>
        <Markdown text={str(props.input.message)} />
      </Match>
    </Switch>
  )
}

/**
 * Rows the user opened or closed, by id. Kept outside the rows so the choice
 * survives them being rebuilt: a subagent's steps when its row is folded and
 * reopened, or every row when switching how much detail chats show.
 */
const picks = new Map<string, boolean>()

/** The row being shown; a fresh object each time so asking again opens it again. */
const [revealing, setRevealing] = createSignal<{ id: string }>()

/**
 * Opens the row with this id, and every folded row holding it, so it can be
 * scrolled to: `[data-id="…"]`. Rows inside a subagent only exist once it
 * opens, so the request stands until `revealed()` says the row has been found.
 */
export function reveal(id: string): void {
  setRevealing({ id })
}

export function revealed(): void {
  setRevealing(undefined)
}

/** The id of the row being shown, for rows that open some other way than a Disclosure, e.g. a long prompt unclamping. */
export const revealingId = () => revealing()?.id

/** The row a Disclosure's contents are in, by its id, for what's in it to know which row it's in. */
const RowId = createContext<string>()

/** A row whose cut-off outputs are to show in full, e.g. for a match of a search past where one's cut off. */
const [unclipped, setUnclipped] = createSignal<{ id: string }>()

/** Shows in full the cut-off outputs drawn in a row now; ones drawn later, e.g. as it's folded and opened again, aren't. */
export function showAllIn(id: string): void {
  setUnclipped({ id })
  setUnclipped(undefined)
}

/** The least time a row that opened by itself stays open. */
const MIN_OPEN_MS = 500

/**
 * A quiet, expandable row: label, detail, trailing status. Shared by tool calls
 * and thinking so everything Claude does between replies reads the same way.
 */
export function Disclosure(props: {
  /** Stable across rebuilds, e.g. a tool_use_id, so the user's choice is remembered. */
  id?: string
  label: string
  detail?: string
  /** Makes the detail a link of its own, e.g. a file's path that opens the file; the rest of the row still folds. */
  onDetail?: () => void
  trailing?: JSX.Element
  /** Shown under the row while collapsed. */
  peek?: JSX.Element
  /** Open while true, folding up once it turns false, until the user opens or closes it. */
  live?: boolean
  /** When something live in its place opened, e.g. the thought it was while streaming: it stays open as that would have. */
  openedAt?: number
  /** Whether a row with this id is folded inside, so revealing it opens this too. */
  holds?: (id: string) => boolean
  /** The user opened or folded it. */
  onToggle?: (open: boolean) => void
  children: JSX.Element
}) {
  // Opened by being live, it stays open a moment at least, so a quick call shows rather than flickering open and shut.
  let openedAt = props.live ? performance.now() : (props.openedAt ?? -Infinity)
  const [lingering, setLingering] = createSignal(!!props.live || performance.now() - openedAt < MIN_OPEN_MS)
  let folding: ReturnType<typeof setTimeout> | undefined
  const fold = () => {
    const left = openedAt + MIN_OPEN_MS - performance.now()
    if (left <= 0) setLingering(false)
    else folding = setTimeout(() => setLingering(false), left)
  }
  if (!props.live && lingering()) fold()
  createEffect(
    on(
      () => !!props.live,
      (live) => {
        clearTimeout(folding)
        if (!live) return fold()
        if (!lingering()) openedAt = performance.now()
        setLingering(true)
      },
      { defer: true },
    ),
  )
  onCleanup(() => clearTimeout(folding))
  // Derived rather than synced by an effect: once the user picks, nothing else
  // (other tools finishing, messages arriving) can change it.
  const shows = (r: { id: string } | undefined) => !!r && (r.id === props.id || !!props.holds?.(r.id))
  if (shows(revealing()) && props.id !== undefined) picks.set(props.id, true)
  const [picked, setPicked] = createSignal(props.id === undefined ? (shows(revealing()) || undefined) : picks.get(props.id))
  const open = () => picked() ?? lingering()
  const toggle = () => {
    const next = !open()
    setPicked(next)
    if (props.id !== undefined) picks.set(props.id, next)
    props.onToggle?.(next)
  }
  createEffect(
    on(
      revealing,
      (r) => {
        if (!shows(r)) return
        setPicked(true)
        if (props.id !== undefined) picks.set(props.id, true)
      },
      { defer: true },
    ),
  )
  return (
    <div data-id={props.id} class="text-ui">
      <button
        onClick={toggle}
        class="group -mx-2 flex w-[calc(100%+1rem)] items-center gap-2 rounded-md px-2 py-1 text-left transition-colors hover:bg-surface pointer-coarse:py-1.5"
      >
        <span class="min-w-0 truncate text-fg-2 group-hover:text-fg">{props.label}</span>
        <span class="min-w-0 flex-1 truncate font-mono text-xs text-fg-3">
          <Show when={props.onDetail} fallback={props.detail}>
            {(open) => (
              // A span, since it's inside the row's button; a click on it opens rather than folds.
              <span
                role="link"
                tabIndex={0}
                title={`Open ${props.detail}`}
                onClick={(e) => (e.stopPropagation(), open()())}
                onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), e.stopPropagation(), open()())}
                class="cursor-pointer hover:text-fg-2 hover:underline"
              >
                {props.detail}
              </span>
            )}
          </Show>
        </span>
        {props.trailing}
        <ChevronRight class={`size-3.5 shrink-0 text-fg-3 transition-transform ${open() ? 'rotate-90' : ''}`} />
      </button>
      <Show when={open()} fallback={<Peek>{props.peek}</Peek>}>
        <div class="mt-1 mb-2 space-y-2 pl-4">
          <RowId.Provider value={props.id}>{props.children}</RowId.Provider>
        </div>
      </Show>
    </div>
  )
}

/**
 * What a folded row shows under it, made when it folds and kept until it opens: not each time it's read, so it isn't
 * rebuilt whenever the row's props change.
 */
function Peek(props: { children?: JSX.Element }) {
  const peek = children(() => props.children)
  return <>{peek() && <div class="mt-1 mb-2 pl-4">{peek()}</div>}</>
}

type ToolProps = {
  id?: string
  name: string
  input: Input
  result?: ToolResult
  /** Output streamed while a Bash command runs; for one in the background, everything it printed. */
  liveOutput?: string
  running: boolean
  /** When the call was made, in ms. */
  startedAt?: number
  cwd?: string
  /** Set when Claude Code tracks the call as a task, e.g. a command left running in the background. */
  task?: Task
  /** Offered while the call runs and the turn waits on it. */
  onBackground?: () => void
  context?: ToolContext
}

// Not every terminals tool: list_terminals' result starts lines with ids too, of terminals it didn't act on.
const TERMINAL_TOOLS =['start_terminal', 'read_terminal', 'restart_terminal', 'stop_terminal', 'send_input'].map((t) => `mcp__terminals__${t}`)

/** The terminal a terminal tool acted on: the one it names, or the one start_terminal says it started. */
function calledTerminal(props: ToolProps) {
  if (!TERMINAL_TOOLS.includes(props.name)) return
  if (props.input.id) return toolTerminal(props.input.id)
  const started = props.result && /^([0-9a-f]+) \[/m.exec(resultText(props.result.content))
  return started ? toolTerminal(started[1]) : undefined
}

/** Output still coming: the call's, while the turn waits on it, or its task's, for as long as that runs. */
const liveOf = (props: ToolProps) =>
  props.task?.status === 'running' || (!props.result && props.running) ? props.liveOutput : undefined

export function ToolCard(props: ToolProps) {
  const live = () => liveOf(props)
  const files = useOpenFile()
  /** What a call acted on, to show beside the chat: its terminal, or the file it read or wrote, where a Read started if it said. */
  const openTarget = () => {
    const show = files?.terminal
    const terminal = show && calledTerminal(props)
    if (terminal) return () => show(terminal.id)
    if (!files || !['Read', 'Write', 'Edit', 'MultiEdit'].includes(props.name)) return
    // A path as it is, not a link: nothing in it is an escape, an anchor or a line number.
    const path = resolvePath(str(props.input.file_path), props.cwd ?? files.cwd())
    if (!path) return
    const line = props.name === 'Read' && typeof props.input.offset === 'number' ? props.input.offset : undefined
    return () => files.open(path, line)
  }
  const checking = useChecking()
  const status = () =>
    props.task?.status === 'running'
      ? 'running'
      : props.result
        ? interrupted(props.result)
          ? 'interrupted'
          : props.result.isError
            ? 'error'
            : 'done'
        : props.running
          ? props.id && checking(props.id)
            ? 'checking'
            : 'running'
          : 'stopped'

  // How long it ran, or has been running, once that's a minute: a call taking a while may have stalled.
  const [now, setNow] = createSignal(Date.now())
  createEffect(() => {
    if (status() !== 'running') return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    onCleanup(() => clearInterval(timer))
  })
  const took = () => {
    // One in the background returned straight away; when its work ended isn't known.
    const end = status() === 'running' ? now() : props.task?.background ? undefined : props.result?.at
    const seconds = props.startedAt && end ? Math.floor((end - props.startedAt) / 1000) : 0
    return seconds >= 60 ? duration(seconds) : undefined
  }

  // Kept while they're the same: every message builds the results anew, and a new <img> for an image already shown flickers.
  const images = createMemo(() => (props.result ? resultImages(props.result.content) : []), [], { equals: sameUrls })

  const questions = () => (props.input.questions as Question[] | undefined) ?? []
  const answers = () =>
    props.name === 'AskUserQuestion' && props.result && !props.result.isError
      ? questionAnswers(questions(), props.result)
      : undefined

  return (
    <Switch
      fallback={
        <Disclosure
          id={props.id}
          label={toolLabel(props.name)}
          detail={props.name === 'ToolSearch' ? loadedTools(props.input, props.result).join(', ') : toolSummary(props.name, props.input, props.cwd)}
          onDetail={openTarget()}
          trailing={
            <>
              <Show when={props.context?.skill}>
                {(skill) => <span class="shrink-0 text-xs text-fg-3 tabular-nums">{compact(splitSkill(skill()).body.length)} chars</span>}
              </Show>
              <Show when={props.context?.errors.length && status() !== 'error'}>
                <span class="shrink-0 text-xs text-danger">Hook failed</span>
              </Show>
              <Show when={took()}>{(t) => <span class="shrink-0 text-xs text-fg-3 tabular-nums">{t()}</span>}</Show>
              {/* Success is the norm and stays silent; only work in progress and failures show. */}
              <Switch>
                <Match when={status() === 'checking'}>
                  <span class="flex shrink-0 items-center gap-1 text-xs text-fg-3" title="Auto mode is checking whether to allow this">
                    <Shield class="size-3.5 animate-pulse" />
                    Checking
                  </span>
                </Match>
                <Match when={status() === 'running'}>
                  <Loader2 class="size-3.5 shrink-0 animate-spin text-fg-3" />
                </Match>
                <Match when={status() === 'error'}>
                  <span class="shrink-0 text-xs text-danger">Failed</span>
                </Match>
                <Match when={status() === 'interrupted'}>
                  <span class="shrink-0 text-xs text-fg-3">Interrupted</span>
                </Match>
              </Switch>
            </>
          }
          // One in the background can run for a long while alongside everything else, so it stays folded; its panel shows it.
          // Checking counts too, so a row doesn't fold between its input streaming in and its output starting.
          live={(status() === 'running' || status() === 'checking') && !props.task?.background}
          peek={
            <Show
              when={!props.task?.background && live()}
              fallback={
                <Show when={images().length}>
                  <ResultImages urls={images()} class="max-h-40" />
                </Show>
              }
            >
              {(text) => <LiveOutput text={text()} class="max-h-40" />}
            </Show>
          }
        >
          <ToolBody {...props} />
        </Disclosure>
      }
    >
      <Match when={props.name === 'TodoWrite'}>
        <Todos todos={(props.input.todos as TodoItem[]) ?? []} />
      </Match>
      <Match when={answers()}>{(a) => <Answers questions={questions()} answers={a()} />}</Match>
    </Switch>
  )
}

/**
 * What a tool call did: its input, then its output. A command in the
 * background returns straight away with only a note saying so; what it
 * printed comes from its own output, and how it ended from its task.
 */
export function ToolBody(props: ToolProps & { /** Fill the space given rather than keep output short. */ fill?: boolean }) {
  // A skill's instructions and the tools loaded say what the call did; its input and "Launching skill" don't add anything.
  const skill = () => (props.name === 'Skill' && props.context?.skill ? splitSkill(props.context.skill) : undefined)
  const tools = () => (props.name === 'ToolSearch' && props.result && !props.result.isError ? loadedTools(props.input, props.result) : [])
  return (
    <Switch
      fallback={
        <>
          <Plain {...props} />
          <Hooks context={props.context} />
        </>
      }
    >
      <Match when={skill()}>
        {(s) => (
          <>
            <Show when={s().dir}>
              <PathLink path={`${s().dir}/SKILL.md`} title="Open the skill’s file as it is now" />
            </Show>
            <Markdown text={s().body} />
            <Hooks context={props.context} />
          </>
        )}
      </Match>
      <Match when={tools().length}>
        <div class="flex flex-wrap gap-1.5">
          <For each={tools()}>{(t) => <span class="rounded-md bg-surface px-2 py-0.5 font-mono text-xs text-fg-2">{t}</span>}</For>
        </div>
        <p class="text-xs text-fg-3">Their definitions joined the context.</p>
      </Match>
    </Switch>
  )
}

/** What hooks that ran after a call added to the context, and the ones that failed. */
function Hooks(props: { context?: ToolContext }) {
  return (
    <>
      <For each={props.context?.hooks}>
        {(h) => (
          <div class="flex items-start gap-1.5 text-xs text-fg-2">
            <Webhook class="mt-0.5 size-3.5 shrink-0 text-fg-3" />
            <span class="min-w-0 whitespace-pre-wrap">
              <span class="text-fg-3">{h.hook ?? 'A hook'} added: </span>
              {h.text}
            </span>
          </div>
        )}
      </For>
      <For each={props.context?.errors}>
        {(e) => (
          <div class="flex items-start gap-1.5 text-xs text-danger">
            <CircleAlert class="mt-0.5 size-3.5 shrink-0" />
            <span class="min-w-0 whitespace-pre-wrap">
              {e.hook ?? 'A hook'} failed{e.command ? ` running ${e.command}` : ''}
              {e.error && e.error !== 'No stderr output' ? `: ${e.error}` : ''}. Claude carried on.
            </span>
          </div>
        )}
      </For>
    </>
  )
}

/** Any other call: its input, then its output. */
function Plain(props: ToolProps & { fill?: boolean }) {
  const live = () => liveOf(props)
  const background = () => !!props.task?.background
  /** A command in the background, whose result is only the note. */
  const shell = () => props.name === 'Bash' && background()
  const tall = () => (props.fill ? '' : 'max-h-96')
  return (
    <>
      <ToolInput name={props.name} input={props.input} />
      <Show when={live()}>{(text) => <LiveOutput text={text()} class={tall()} />}</Show>
      <Show when={props.onBackground && !props.result && props.running && !background()}>
        <button onClick={() => props.onBackground!()} class="text-xs text-fg-3 transition-colors hover:text-fg-2">
          Run in background
        </button>
      </Show>
      <Show
        when={shell() && props.task}
        fallback={
          <Show when={props.result}>
            {(r) => {
              const images = () => resultImages(r().content)
              const text = () => (images().length ? resultText(r().content).replace(/^\[image\]$/gm, '').trim() : resultText(r().content))
              const file = () => (props.name === 'Read' && !r().isError ? numbered(text()) : undefined)
              return (
                <>
                  <Show
                    when={file()}
                    fallback={
                      <Show when={text() || !images().length}>
                        <Pre text={text() || '(no output)'} class={r().isError ? 'text-danger' : ''} fill={props.fill} />
                      </Show>
                    }
                  >
                    {(f) => (
                      <>
                        <Pre text={f().code} from={f().from} lang={languageOf(str(props.input.file_path))} fill={props.fill} />
                        <Show when={f().rest}>{(rest) => <Pre text={rest()} fill={props.fill} />}</Show>
                      </>
                    )}
                  </Show>
                  <Show when={images().length}>
                    <ResultImages urls={images()} class="max-h-[32rem] max-w-full" />
                  </Show>
                </>
              )
            }}
          </Show>
        }
      >
        {(task) => (
          <>
            <Show when={task().status !== 'running' && props.liveOutput}>
              {(text) => <Pre text={text()} fill={props.fill} tail cut={text().length >= BASH_KEEP} />}
            </Show>
            <p class={`text-xs ${task().status === 'failed' ? 'text-danger' : 'text-fg-3'}`}>
              {task().status === 'running' ? 'Running in the background' : task().summary || (task().status === 'stopped' ? 'Stopped' : 'Finished')}
            </p>
          </>
        )}
      </Show>
    </>
  )
}

const preClass = 'overflow-auto rounded-lg bg-surface px-3 py-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-fg-2'

/**
 * Text still arriving, staying scrolled to its newest line unless the user scrolls up. Given a language, it's
 * highlighted as far as that has caught up.
 */
function LiveOutput(props: { text: string; class: string; lang?: string }) {
  let el!: HTMLPreElement
  let code!: HTMLElement
  let pinned = true
  const lit = highlighted(() => props.text, () => props.lang, false)
  /** What arrived after the highlighted part, plain. */
  let tail = new Text()
  let shown: string | undefined
  // Filled by hand rather than by Solid, since highlighting replaces what's inside.
  createEffect(() => {
    const l = lit()
    const text = props.text
    const from = l && text.startsWith(l.code) ? l : undefined
    if (from?.code !== shown || !tail.parentNode) {
      if (from) code.innerHTML = from.html
      else code.textContent = ''
      tail = new Text()
      code.append(tail)
      shown = from?.code
    }
    tail.data = text.slice(from?.code.length ?? 0)
    if (pinned) el.scrollTop = el.scrollHeight
  })
  return (
    <pre ref={el} onScroll={() => (pinned = el.scrollHeight - el.scrollTop - el.clientHeight < 8)} class={`${preClass} ${props.class}`}>
      <code ref={code} />
    </pre>
  )
}

const LIMIT = 4000

/**
 * A file as Read returns it, a line number and a tab before each line, split
 * into its first line's number and the code. Anything after the numbered lines,
 * such as a reminder, is the rest.
 */
function numbered(text: string): { from: number; code: string; rest: string } | undefined {
  const lines = text.split('\n')
  let n = 0
  while (n < lines.length && /^\s*\d+\t/.test(lines[n])) n++
  if (!n) return
  return {
    from: Number(lines[0].split('\t')[0]),
    code: lines.slice(0, n).map((l) => l.slice(l.indexOf('\t') + 1)).join('\n'),
    rest: lines.slice(n).join('\n').trim(),
  }
}

export function Pre(props: {
  text: string
  class?: string
  /** No height limit. */
  fill?: boolean
  /** To highlight it as, e.g. from languageOf(). */
  lang?: string
  /** The first line's number, to number the lines in a gutter. Lines then don't wrap. */
  from?: number
  /** Output whose end matters most, like a log's: cut down to its last lines rather than its first. */
  tail?: boolean
  /** The text is only the end of something longer, whose start wasn't kept. */
  cut?: boolean
}) {
  const [full, setFull] = createSignal(false)
  const row = useContext(RowId)
  createEffect(() => row !== undefined && unclipped()?.id === row && setFull(true))
  const long = () => props.text.length > LIMIT
  const shown = () =>
    full() || !long() ? props.text : props.tail ? '…\n' + props.text.slice(-LIMIT) : props.text.slice(0, LIMIT) + '\n…'
  let code!: HTMLElement
  // Filled by hand rather than by Solid, since highlighting replaces what's inside.
  createEffect(() => {
    code.textContent = shown()
    // Straight away where it can be: a call's input replaces the one that streamed in, and shouldn't flash plain.
    onCleanup(highlightWhenSeen(code, shown(), props.lang, true))
  })
  const numbers = () => {
    const lines = shown().split('\n').map((_, i) => String(props.from! + i))
    // The "…" a cut-off file ends with isn't a line of it.
    if (long() && !full()) lines[lines.length - 1] = ''
    return lines.join('\n')
  }
  return (
    <div>
      <pre class={`${props.fill ? '' : 'max-h-96'} ${preClass} ${props.from !== undefined ? 'flex !whitespace-pre !px-0' : ''} ${props.class ?? ''}`}>
        <Show when={props.from !== undefined}>
          <span class="sticky left-0 shrink-0 select-none bg-surface pr-3 pl-3 text-right text-fg-3 opacity-70">{numbers()}</span>
        </Show>
        <code ref={code} class={props.from !== undefined ? 'pr-3' : ''} />
      </pre>
      <Show when={long()}>
        <button onClick={() => setFull(!full())} class="mt-1.5 text-xs text-fg-3 hover:text-fg-2">
          {full() ? 'Show less' : `Show ${props.cut ? 'the last' : 'all'} ${props.text.length.toLocaleString()} characters`}
        </button>
      </Show>
      <Show when={props.cut && (full() || !long())}>
        <p class="mt-1.5 text-xs text-fg-3">Earlier output wasn't kept</p>
      </Show>
    </div>
  )
}

/**
 * An edit: the old text, then the new. `after` undefined: the new text hasn't started arriving. Each side is
 * highlighted whole, so a string or comment that spans lines is still one; a line shows plain until it's caught up.
 */
function Diff(props: { before: string; after?: string; lang?: string; live?: boolean }) {
  /**
   * Each line of a side, with its HTML once highlighting has caught up with all of it. Memos, and lines that didn't
   * change kept as they were, since while it streams the input changes every frame but mostly at its end.
   */
  const side = (text: () => string) => {
    const code = createMemo(text)
    const lit = highlighted(code, () => props.lang, !props.live)
    let last: { text: string; html?: string }[] = []
    return createMemo(() => {
      const t = code()
      const l = lit()
      const html = l && t.startsWith(l.code) ? l.html.split('<br>') : []
      // The last highlighted line may have been cut off part way, unless the highlight is of the whole text.
      const whole = l?.code === t ? html.length : html.length - 1
      last = t.split('\n').map((text, i) => {
        const h = i < whole ? html[i] : undefined
        return last[i]?.text === text && last[i].html === h ? last[i] : { text, html: h }
      })
      return last
    })
  }
  const before = side(() => props.before)
  const after = side(() => props.after ?? '')
  const line = (sign: string, l: () => { text: string; html?: string }, tone: string) => (
    <div class={`flex px-3 ${tone}`}>
      <span class="w-4 shrink-0 select-none opacity-70">{sign}</span>
      <Show when={l().html !== undefined} fallback={<span class="min-w-0 whitespace-pre-wrap break-words text-fg-2">{l().text}</span>}>
        <span class="min-w-0 whitespace-pre-wrap break-words text-fg-2" innerHTML={l().html} />
      </Show>
    </div>
  )
  return (
    <div class="overflow-auto rounded-lg bg-surface py-2 font-mono text-xs leading-relaxed">
      <Index each={before()}>{(l) => line('−', l, 'bg-danger/10 text-danger')}</Index>
      <Show when={props.after !== undefined}>
        <Index each={after()}>{(l) => line('+', l, 'bg-ok/10 text-ok')}</Index>
      </Show>
    </div>
  )
}

interface TodoItem {
  content: string
  status: 'pending' | 'in_progress' | 'completed'
  activeForm?: string
}

function Todos(props: { todos: TodoItem[] }) {
  return (
    <div class="my-1 space-y-1 text-ui">
      <For each={props.todos}>
        {(t) => (
          <div class="flex items-start gap-2.5">
            <span class="grid h-5 w-3.5 shrink-0 place-items-center">
              <Switch fallback={<span class="size-2 rounded-full border border-fg-3" />}>
                <Match when={t.status === 'completed'}>
                  <Check class="size-3.5 text-fg-3" />
                </Match>
                <Match when={t.status === 'in_progress'}>
                  <span class="size-2 rounded-full bg-accent" />
                </Match>
              </Switch>
            </span>
            <span
              class={`leading-5 ${t.status === 'completed' ? 'text-fg-3 line-through decoration-fg-3/50' : t.status === 'in_progress' ? 'text-fg' : 'text-fg-2'}`}
            >
              {t.status === 'in_progress' ? (t.activeForm ?? t.content) : t.content}
            </span>
          </div>
        )}
      </For>
    </div>
  )
}
