import { For, Index, Show, createEffect, createSignal, onCleanup, type JSX } from 'solid-js'
import { BookOpen, Bot, Check, ChevronRight, CircleAlert, Columns3, FileText, GitBranch, KeyRound, MessageSquare, Scissors, Webhook, X } from '../icons'
import { blockquote, type SentComment } from '../../shared/comments.ts'
import type { CardContext } from '../../shared/cardContext.ts'
import type { Move } from '../../shared/forkNote.ts'
import type { CardStatus, WorktreeStep } from '../../shared/protocol.ts'
import { basename } from '../folders.ts'
import type { SentUpload } from '../../shared/uploads.ts'
import type { ShownImage } from '../images.ts'
import { Link } from '../router.tsx'
import { STATUS_LABELS } from '../stores/cards.ts'
import { Attachments, type ContextChip } from '../components/Attachments.tsx'
import { Markdown } from '../components/Markdown.tsx'
import { PathLink } from '../components/PathLink.tsx'
import { PromptText } from '../components/PromptChip.tsx'
import { Disclosure, revealingId, splitSkill } from '../components/ToolCard.tsx'
import { LiveDot, compact, plural } from '../components/ui.tsx'
import { duration, type Chip, type Item } from './model.ts'

/* The pieces a transcript is drawn from, other than tool calls and subagents. */

/** Compacting now: how much is going in, and for how long so far. Claude Code says nothing in between. */
export function CompactingLine(props: { since: number; tokens?: number }) {
  const [now, setNow] = createSignal(Date.now())
  const timer = setInterval(() => setNow(Date.now()), 1000)
  onCleanup(() => clearInterval(timer))
  return (
    <div class="my-8 flex items-center gap-3 text-xs text-fg-3">
      <div class="h-px flex-1 bg-line" />
      <span class="flex items-center gap-2 tabular-nums">
        <LiveDot />
        Compacting{props.tokens ? ` ${compact(props.tokens)} tokens` : ''} · {duration(Math.max(0, Math.round((now() - props.since) / 1000)))}
      </span>
      <div class="h-px flex-1 bg-line" />
    </div>
  )
}

/**
 * Claude Code making the worktree a chat starts in: each step so far, with how long it took or has been going, and a
 * hook's latest output while it runs. Runners from before steps were sent show just the heading.
 */
export function WorktreeProgress(props: { name?: string; steps?: WorktreeStep[] }) {
  const [now, setNow] = createSignal(Date.now())
  const timer = setInterval(() => setNow(Date.now()), 1000)
  onCleanup(() => clearInterval(timer))
  const secs = (ms: number) => duration(Math.max(0, Math.round(ms / 1000)))
  return (
    <div class="mt-4 text-ui text-fg-3">
      <div class="flex h-6 items-center gap-2">
        <GitBranch class="size-3.5 shrink-0 animate-pulse" /> Making worktree
        <Show when={props.name}>{(name) => <span class="min-w-0 truncate font-mono text-xs">{name()}</span>}</Show>
        <Show when={props.steps?.[0]}>{(first) => <span class="ml-auto shrink-0 text-xs tabular-nums">{secs(now() - first().started)}</span>}</Show>
      </div>
      {/* By position: each update sends every step anew, and a running step's row shouldn't start over with it. */}
      <Index each={props.steps}>
        {(step) => (
          <div class="pl-5.5">
            <div class="flex h-6 items-center gap-2">
              <span class="grid size-3.5 shrink-0 place-items-center">
                <Show when={step().state === 'running'} fallback={step().state === 'failed' ? <X class="size-3.5 text-danger" /> : <Check class="size-3.5" />}>
                  <LiveDot />
                </Show>
              </span>
              <span class={`min-w-0 truncate ${step().state === 'running' ? 'text-fg-2' : step().state === 'failed' ? 'text-danger' : ''}`}>{step().label}</span>
              <span class="ml-auto shrink-0 text-xs tabular-nums">{secs(step().took ?? now() - step().started)}</span>
            </div>
            <Show when={step().output}>
              {(output) => (
                <div class={`truncate pb-1 pl-5.5 font-mono text-xs ${step().state === 'failed' ? 'text-danger' : ''}`} title={output()}>
                  {output()}
                </div>
              )}
            </Show>
          </div>
        )}
      </Index>
    </div>
  )
}

/**
 * Where the conversation was compacted: how and how much, opening to the
 * summary Claude carries on from in place of everything above.
 */
export function CompactDivider(props: { item: Extract<Item, { kind: 'compact' }>; summary?: string }) {
  const [open, setOpen] = createSignal(false)
  const label = () => {
    const how = props.item.trigger === 'manual' ? 'Compacted with /compact' : props.item.trigger === 'auto' ? 'Compacted automatically' : 'Compacted'
    const size = props.item.preTokens ? `${compact(props.item.preTokens)}${props.item.postTokens ? ` → ${compact(props.item.postTokens)}` : ''} tokens` : ''
    return [how, size, props.item.seconds ? duration(props.item.seconds) : ''].filter(Boolean).join(' · ')
  }
  return (
    <div class="my-8">
      <button
        type="button"
        disabled={!props.summary}
        onClick={() => setOpen(!open())}
        class="flex w-full items-center gap-3 text-xs text-fg-3 enabled:hover:text-fg-2"
      >
        <div class="h-px flex-1 bg-line" />
        <span class="flex items-center gap-1 tabular-nums">
          {label()}
          <Show when={props.summary}>
            <ChevronRight class={`size-3.5 transition-transform ${open() ? 'rotate-90' : ''}`} />
          </Show>
        </span>
        <div class="h-px flex-1 bg-line" />
      </button>
      <Show when={open() && props.summary}>
        {(summary) => (
          <div class="mt-3 max-h-[32rem] overflow-auto rounded-lg border border-edge px-4 py-3 text-ui text-fg-2">
            <p class="mb-2 text-xs text-fg-3">What Claude carries on from, in place of the conversation above:</p>
            <Markdown text={summary()} />
          </div>
        )}
      </Show>
    </div>
  )
}

/** Something Claude Code did to the conversation: a quiet line where it happened, opening to its details if it has any. */
export function Notice(props: { icon: typeof Scissors; text: string; danger?: boolean; action?: { label: string; run: () => void }; children?: JSX.Element }) {
  const [open, setOpen] = createSignal(false)
  return (
    <div class="my-3 text-xs">
      <div class={`flex items-center gap-1.5 ${props.danger ? 'text-danger' : 'text-fg-3'}`}>
        <props.icon class="size-3.5 shrink-0" />
        <Show when={props.children} fallback={<span>{props.text}</span>}>
          <button type="button" class="flex min-w-0 items-center gap-1 text-left hover:text-fg-2" onClick={() => setOpen(!open())}>
            {props.text}
            <ChevronRight class={`size-3.5 shrink-0 transition-transform ${open() ? 'rotate-90' : ''}`} />
          </button>
        </Show>
        <Show when={props.action}>
          {(action) => (
            <>
              <span>·</span>
              <button type="button" onClick={() => action().run()} class="-mx-1 shrink-0 rounded px-1 py-0.5 text-fg-2 transition-colors hover:bg-surface hover:text-fg">
                {action().label}
              </button>
            </>
          )}
        </Show>
      </div>
      <Show when={open()}>
        <div class="mt-2 pl-5">{props.children}</div>
      </Show>
    </div>
  )
}

/** An error in place of Claude's reply, said once, with the fix where Badger can do it. */
export function ApiError(props: { item: Extract<Item, { kind: 'api_error' }>; onLogin?: () => void }) {
  const login = () => props.item.error === 'authentication_failed'
  return (
    <div class="my-4 flex items-start gap-2.5 rounded-lg border border-danger/30 bg-danger/5 px-3 py-2.5 text-ui">
      {login() ? <KeyRound class="mt-0.5 size-4 shrink-0 text-danger" /> : <CircleAlert class="mt-0.5 size-4 shrink-0 text-danger" />}
      <div class="min-w-0 flex-1">
        <div class="text-fg">{login() ? 'Claude Code’s login has expired' : props.item.text || 'Claude Code couldn’t reach Claude'}</div>
        <Show when={login()}>
          <div class="text-xs text-fg-3">Log in again, then send your message again.</div>
        </Show>
      </div>
      <Show when={login() && props.onLogin}>
        <button
          type="button"
          onClick={() => props.onLogin!()}
          class="shrink-0 rounded-md border border-edge px-2.5 py-1 text-xs text-fg-2 transition-colors hover:bg-surface hover:text-fg"
        >
          Log in in a terminal
        </button>
      </Show>
    </div>
  )
}

/** A prompt's context as a chip. */
/** A comment that went with a message, as a chip that opens to what it quoted and what was said. */
export function commentChip(c: SentComment): ContextChip {
  const code = c.kind === 'diff' || c.kind === 'file'
  return {
    icon: MessageSquare,
    label: c.label,
    body: () => (
      <>
        <Show when={code} fallback={<Markdown text={blockquote(c.quote)} />}>
          <pre class="font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-fg-3">{c.quote}</pre>
        </Show>
        <Show when={c.text}>
          <p class="mt-2 whitespace-pre-wrap text-fg">{c.text}</p>
        </Show>
      </>
    ),
  }
}

export function contextChip(chip: Chip): ContextChip {
  switch (chip.type) {
    case 'skill': {
      const { dir, body } = splitSkill(chip.text)
      return {
        icon: BookOpen,
        label: `${dir ? basename(dir) : 'Skill'} skill`,
        meta: `${compact(body.length)} chars`,
        body: () => (
          <>
            <Show when={dir}>
              <PathLink path={`${dir}/SKILL.md`} title="Open the skill’s file as it is now" class="mb-1.5" />
            </Show>
            <Markdown text={body} />
          </>
        ),
      }
    }
    case 'instructions': {
      const names = [...new Set(chip.files.map((f) => (f.type === 'AutoMem' ? 'memory' : basename(f.path))))]
      return {
        icon: FileText,
        label: names.join(', '),
        meta: chip.files.length > 1 ? plural(chip.files.length, 'file') : undefined,
        body: () => (
          <For each={chip.files}>
            {(f) => (
              <div class="mb-3 last:mb-0">
                <PathLink path={f.path} class="mb-1" />
                <Markdown text={f.content} />
              </div>
            )}
          </For>
        ),
      }
    }
    case 'hook':
      return { icon: Webhook, label: `${chip.hook ?? 'A'} hook`, body: () => <p class="whitespace-pre-wrap">{chip.text}</p> }
    case 'git':
      return { icon: GitBranch, label: 'Git changed', body: () => <p class="whitespace-pre-wrap">{chip.text}</p> }
    case 'hook_error':
      return {
        icon: CircleAlert,
        label: `${chip.hook ?? 'A'} hook failed`,
        danger: true,
        body: () => (
          <p class="whitespace-pre-wrap">
            {chip.command ? <span class="font-mono text-xs">{chip.command}</span> : 'It'} failed
            {chip.error && chip.error !== 'No stderr output' ? `: ${chip.error}` : ''}. Claude carried on.
          </p>
        ),
      }
  }
}

/** How long nothing has to stream before the working line shows. */
const WORKING_AFTER_MS = 250

export function WorkingLine(props: { detail?: string }) {
  // Only once the wait lasts: between one block and the next, or a quick call and its result, nothing streams for a
  // moment, and the line popping in and out for it jumps the transcript.
  const [shown, setShown] = createSignal(false)
  const timer = setTimeout(() => setShown(true), WORKING_AFTER_MS)
  onCleanup(() => clearTimeout(timer))
  return (
    <Show when={shown()}>
      <div class="mt-4 flex h-6 items-center gap-2 text-ui text-fg-3">
        <LiveDot /> Working
        <Show when={props.detail}>
          <span class="min-w-0 truncate font-mono text-xs">{props.detail}</span>
        </Show>
      </div>
    </Show>
  )
}

const badge = 'inline-flex max-w-[80%] items-center gap-2 rounded-full border border-line px-3 py-1 text-ui'

/** A card as a pill linking to it. */
export function CardBadge(props: { card: { id: number; title: string; status: CardStatus } }) {
  return (
    <Link to={{ kind: 'card', id: props.card.id }} class={`${badge} text-fg-2 transition-colors hover:bg-surface hover:text-fg`}>
      <Columns3 class="size-3.5 shrink-0 text-fg-3" />
      <span class="min-w-0 truncate">
        <span class="text-fg-3">#{props.card.id}</span>{' '}
        {props.card.title}
      </span>
      <span class="shrink-0 text-xs text-fg-3">{STATUS_LABELS[props.card.status]}</span>
    </Link>
  )
}

/** Card context with no prompt to attach to, as a badge under the user's message linking to the card. */
export function CardContextBadge(props: { context: CardContext }) {
  return (
    <div class="-mt-2 mb-4 -ml-3 flex justify-start">
      <Show when={props.context.card} fallback={<span class={`${badge} text-fg-3`}><Columns3 class="size-3.5" />No longer on a card</span>}>
        {(card) => <CardBadge card={card()} />}
      </Show>
    </div>
  )
}

/**
 * A user's message; long ones (big pastes) are clamped with a fade until expanded. Left-aligned, hanging
 * its padding into the margin so the text lines up with Claude's. Children go beside it, e.g. a queued one's buttons.
 */
export function UserMessage(props: {
  /** Its message's uuid, to be found by, e.g. to go to a match of a search in it, which unclamps it. */
  id?: string
  text: string
  /** It was a slash command Claude Code ran, so its first word shows as one. */
  command?: boolean
  pastes?: string[]
  images?: ShownImage[]
  uploads?: (Pick<SentUpload, 'name' | 'size'> & { path?: string })[]
  card?: CardContext
  /** Where a fork moved to, as Claude was told with this message. */
  move?: Move
  /** Other context Claude was given with it. */
  context?: ContextChip[]
  /** Given, an open paste or context offers to open in a panel. */
  onOpenAttachment?: (part: string) => void
  /** The subagent it was sent to, if it went to one through the chat. */
  to?: string
  /** Replaces the spacing it has in the transcript. */
  class?: string
  /** How tall it gets before it's clamped. */
  maxHeight?: string
  children?: JSX.Element
}) {
  const [overflows, setOverflows] = createSignal(false)
  const [expanded, setExpanded] = createSignal(false)
  const clamped = () => overflows() && !expanded()
  createEffect(() => props.id && revealingId() === props.id && setExpanded(true))
  return (
    <div data-id={props.id} class={`flex items-center justify-start gap-1 ${props.class ?? 'mt-8 mb-4 first:mt-0'}`}>
      <div class="-ml-4 max-w-[80%] min-w-0 bg-surface rounded-2xl px-4 py-2.5 text-message leading-relaxed">
        <Show when={props.to}>
          <div class="mb-1 flex min-w-0 items-center gap-1 text-xs text-fg-3">
            <Bot class="size-3.5 shrink-0" />
            <span class="truncate">To {props.to}</span>
          </div>
        </Show>
        <Show when={props.pastes?.length || props.images?.length || props.uploads?.length || props.card || props.move || props.context?.length}>
          <Attachments
            pastes={props.pastes ?? []}
            images={props.images ?? []}
            uploads={props.uploads}
            card={props.card}
            move={props.move}
            context={props.context}
            onOpen={props.onOpenAttachment}
            class={props.text ? 'mb-2' : ''}
          />
        </Show>
        <Show when={props.text}>
          <div
            ref={(el) => {
              // Re-measured on resize: width changes rewrap the text, and hidden chats measure as 0.
              const observer = new ResizeObserver(() => !expanded() && setOverflows(el.scrollHeight > el.clientHeight))
              observer.observe(el)
              onCleanup(() => observer.disconnect())
            }}
            class="overflow-hidden whitespace-pre-wrap"
            style={{
              'max-height': expanded() ? undefined : (props.maxHeight ?? '18rem'),
              'mask-image': clamped() ? 'linear-gradient(to bottom, black 70%, transparent)' : undefined,
            }}
          >
            <PromptText text={props.text} command={props.command} />
          </div>
          <Show when={overflows()}>
            <button class="mt-1 text-xs text-fg-3 hover:text-fg-2" onClick={() => setExpanded(!expanded())}>
              {expanded() ? 'Show less' : 'Show more'}
            </button>
          </Show>
        </Show>
      </div>
      {props.children}
    </div>
  )
}

/** When each streamed message's thought opened, so the thought it becomes once it's in stays open as long as it would have. */
const thoughtsOpened = new Map<string, number>()

/** A thought; `stream` is the streamed message it's from, if it was, live or finished. */
export function Thinking(props: { id?: string; text: string; live?: boolean; stream?: string }) {
  const stream = props.stream
  if (stream && props.live && !thoughtsOpened.has(stream)) thoughtsOpened.set(stream, performance.now())
  const openedAt = stream && !props.live ? thoughtsOpened.get(stream) : undefined
  if (openedAt !== undefined) thoughtsOpened.delete(stream!)
  return (
    <Disclosure id={props.id} label={props.live ? 'Thinking' : 'Thought'} trailing={props.live && <LiveDot />} live={props.live} openedAt={openedAt}>
      <div class="text-ui leading-relaxed whitespace-pre-wrap text-fg-2">{props.text}</div>
    </Disclosure>
  )
}

/** Ticks once a minute for every <Idle> on the page. */
const [now, setNow] = createSignal(Date.now())
setInterval(() => setNow(Date.now()), 60_000)

/** How long the chat sat idle after a turn: until the next prompt, or until now. */
export function Idle(props: { from: number; until?: number }) {
  const label = () => {
    const minutes = Math.floor(((props.until ?? now()) - props.from) / 60_000)
    if (minutes < 1) return props.until ? '' : ' · just now'
    if (minutes < 60) return ` · ${minutes}m idle`
    const hours = Math.floor(minutes / 60)
    if (hours < 24) return ` · ${hours}h idle`
    return ` · ${Math.floor(hours / 24)}d idle`
  }
  return <span title={new Date(props.from).toLocaleString()}>{label()}</span>
}

