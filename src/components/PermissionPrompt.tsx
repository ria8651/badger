import { For, Match, Show, Switch, createEffect, createSignal, on, onCleanup, type JSX } from 'solid-js'
import { createStore, reconcile } from 'solid-js/store'
import { Check, ChevronDown, X } from '../icons'
import type { AnswerDraft, PendingPermission } from '../../shared/protocol.ts'
import { socket } from '../api.ts'
import { Markdown } from './Markdown.tsx'
import { PlanActions, PlanEditor, planText, planTitle } from './Plan.tsx'
import { CommentablePlan } from './ReplyComments.tsx'
import { ToolInput, relPath, toolLabel, toolSummary, type Question } from './ToolCard.tsx'
import { Button, GhostButton, noteClass } from './ui.tsx'

/** What's typed in each prompt, by request id. Kept outside them so it survives switching chats. */
const [notes, setNotes] = createSignal<Record<string, string>>({})

export function PermissionPrompt(props: {
  sessionId: string
  permission: PendingPermission
  cwd?: string
  /** Set when the prompt is from a chat this one started, e.g. "Merge worktree". */
  from?: string
  /** Opens a plan in a panel beside the chat, where there are panels. */
  onOpenPlan?: () => void
  /** The plan is on screen in a panel, so the prompt needn't show it too. */
  planShown?: boolean
}) {
  const p = () => props.permission
  const feedback = () => notes()[p().requestId] ?? ''
  const setFeedback = (note: string) => setNotes((all) => ({ ...all, [p().requestId]: note }))

  // Allowing can't carry a message, so the server sends a note given with it on as the next one.
  const respond = (decision: 'allow' | 'allow_always' | 'deny', updatedInput?: Record<string, unknown>, message = feedback().trim()) => {
    socket.send({
      type: 'permission',
      sessionId: props.sessionId,
      requestId: p().requestId,
      decision,
      message: message || undefined,
      updatedInput,
    })
    setNotes(({ [p().requestId]: _, ...rest }) => rest)
  }

  return (
    <Switch
      fallback={
        <Shell
          id={p().requestId}
          from={props.from}
          title={`Allow ${toolLabel(p().toolName)}?`}
          subtitle={toolSummary(p().toolName, p().input, props.cwd)}
          actions={
            <>
              <FeedbackInput value={feedback()} onChange={setFeedback} placeholder="Tell Claude why, or what to do instead (optional)" />
              <div class="flex flex-wrap gap-2 pt-1">
                <Button primary onClick={() => respond('allow')}>Allow</Button>
                <Show when={p().canAlwaysAllow}>
                  <Button onClick={() => respond('allow_always')}>Always allow</Button>
                </Show>
                <Button onClick={() => respond('deny')}>Deny</Button>
              </div>
            </>
          }
        >
          <ToolInput name={p().toolName} input={p().input} />
          <Show when={p().autoModeUnchecked}>
            <p class="text-xs text-fg-3">Auto mode couldn’t check this call, so it’s asking you.</p>
          </Show>
          <Show when={p().blockedPath}>
            {(path) => (
              <p class="text-xs text-danger">Outside allowed directories: {relPath(path(), props.cwd)}</p>
            )}
          </Show>
        </Shell>
      }
    >
      <Match when={p().toolName === 'AskUserQuestion'}>
        <QuestionPrompt
          from={props.from}
          sessionId={props.sessionId}
          requestId={p().requestId}
          input={p().input}
          draft={p().answers}
          onAnswer={(answers) => respond('allow', { ...p().input, answers })}
          onSkip={(message) => respond('deny', undefined, message)}
        />
      </Match>
      <Match when={p().toolName === 'ExitPlanMode'}>
        <Shell
          id={p().requestId}
          from={props.from}
          title="Ready to leave plan mode?"
          subtitle={planTitle(planText(p()))}
          actions={<PlanActions sessionId={props.sessionId} permission={p()} onOpen={props.planShown ? undefined : props.onOpenPlan} />}
        >
          <Show when={!props.planShown} fallback={<p class="text-xs text-fg-3">The plan is open beside the chat.</p>}>
            <CommentablePlan requestId={p().requestId} class="border border-line px-4 py-3 rounded-lg">
              <PlanEditor sessionId={props.sessionId} permission={p()} />
            </CommentablePlan>
          </Show>
        </Shell>
      </Match>
    </Switch>
  )
}

/** A plain copy of store data, which structuredClone can't take. */
const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value))

/**
 * Every question at once, so ones that depend on each other can be read together.
 * Half-finished answers are saved with the pending question on the server, so they
 * survive reloads and switching chats, and every tab shows the same ones.
 */
function QuestionPrompt(props: {
  from?: string
  sessionId: string
  requestId: string
  input: Record<string, unknown>
  /** Saved answers; changes when another tab edits them. */
  draft?: AnswerDraft
  onAnswer: (answers: Record<string, string>) => void
  /** With what was answered before skipping, if anything, for Claude to know. */
  onSkip: (message: string) => void
}) {
  const questions = () => (props.input.questions as Question[]) ?? []
  const [picked, setPicked] = createStore<Record<string, string[]>>(copy(props.draft?.picked ?? {}))
  const [other, setOther] = createStore<Record<string, string>>(copy(props.draft?.other ?? {}))

  let saveTimer: ReturnType<typeof setTimeout> | undefined
  let unsaved = false
  const save = () => {
    clearTimeout(saveTimer)
    if (!unsaved) return
    unsaved = false
    const answers = copy({ picked, other })
    socket.send({ type: 'answer_draft', sessionId: props.sessionId, requestId: props.requestId, answers })
  }
  const edited = () => {
    unsaved = true
    clearTimeout(saveTimer)
    saveTimer = setTimeout(save, 300)
  }
  onCleanup(save)
  // Another tab's edit never overwrites what's picked here and not yet saved.
  createEffect(
    on(
      () => props.draft,
      (draft) => {
        if (!draft || unsaved) return
        setPicked(reconcile(copy(draft.picked)))
        setOther(reconcile(copy(draft.other)))
      },
      { defer: true },
    ),
  )

  const toggle = (q: Question, label: string) => {
    const cur = picked[q.question] ?? []
    if (q.multiSelect) setPicked(q.question, cur.includes(label) ? cur.filter((l) => l !== label) : [...cur, label])
    else setPicked(q.question, cur.includes(label) ? [] : [label])
    edited()
  }

  // With an option picked, the text box is a note on it rather than another answer.
  const answer = (q: Question) => {
    const labels = (picked[q.question] ?? []).join(', ')
    const note = other[q.question]?.trim() ?? ''
    return labels && note ? `${labels} — ${note}` : labels || note
  }
  const unanswered = () => questions().filter((q) => !answer(q)).length

  const submit = () => {
    clearTimeout(saveTimer)
    unsaved = false
    props.onAnswer(Object.fromEntries(questions().map((q) => [q.question, answer(q) || 'No answer'])))
  }
  const skip = () => {
    clearTimeout(saveTimer)
    unsaved = false
    const answered = questions().filter(answer).map((q) => `- ${q.question}: ${answer(q)}`)
    props.onSkip(answered.length ? `I skipped answering, but had put:\n${answered.join('\n')}` : '')
  }

  return (
    <Shell
      id={props.requestId}
      from={props.from}
      title={questions().length > 1 ? `Claude has ${questions().length} questions` : 'Claude has a question'}
      actions={
        <div class="flex flex-wrap items-center gap-2 pt-1">
          {/* Unanswered questions go back as "No answer"; Skip declines the whole set. */}
          <Button primary disabled={unanswered() === questions().length} onClick={submit}>
            Submit
          </Button>
          <Button onClick={skip}>{questions().length > 1 ? 'Skip all' : 'Skip'}</Button>
          <Show when={unanswered() && questions().length > 1}>
            <span class="ml-auto text-xs tabular-nums text-fg-3">{unanswered()} unanswered</span>
          </Show>
        </div>
      }
    >
      <div class="space-y-5">
        <For each={questions()}>
          {(q) => {
            // Only the picked option's preview: following the pointer would reflow the options under it.
            const preview = () => q.options.find((o) => o.label === picked[q.question]?.[0])?.preview
            return (
              <div class="space-y-2">
                <div class="flex items-baseline gap-2">
                  <Show when={q.header && questions().length > 1}>
                    <span class="shrink-0 text-xs text-fg-3">{q.header}</span>
                  </Show>
                  <p class="min-w-0 whitespace-pre-wrap text-fg">{q.question}</p>
                </div>
                <Show when={q.multiSelect}>
                  <p class="text-xs text-fg-3">Pick any that apply.</p>
                </Show>
                <div class="grid gap-1.5">
                  <For each={q.options}>
                    {(o) => {
                      const on = () => picked[q.question]?.includes(o.label)
                      return (
                        <button
                          onClick={() => toggle(q, o.label)}
                          class={`flex items-start gap-2.5 border px-3 py-2 text-left transition-colors rounded-lg ${
                            on() ? 'border-fg-3 bg-surface' : 'border-line hover:bg-surface/60'
                          }`}
                        >
                          <span
                            class={`mt-0.5 grid size-3.5 shrink-0 place-items-center border ${
                              q.multiSelect ? 'rounded-sm' : 'rounded-full'
                            } ${on() ? 'border-primary bg-primary text-on-primary' : 'border-edge'}`}
                          >
                            <Show when={on()}>
                              <Check size={10} stroke-width={3} />
                            </Show>
                          </span>
                          <span class="min-w-0">
                            <span class="block text-fg">{o.label}</span>
                            <Show when={o.description}>
                              <span class="mt-0.5 block text-xs text-fg-3">{o.description}</span>
                            </Show>
                          </span>
                        </button>
                      )
                    }}
                  </For>
                  <textarea
                    value={other[q.question] ?? ''}
                    onInput={(e) => {
                      setOther(q.question, e.currentTarget.value)
                      edited()
                    }}
                    placeholder={picked[q.question]?.length ? 'Add a note…' : 'Other…'}
                    rows={1}
                    class={noteClass}
                  />
                </div>
                <Show when={preview()}>
                  {(text) => (
                    <div class="border border-line px-4 py-3 rounded-lg">
                      <Markdown text={text()} />
                    </div>
                  )}
                </Show>
              </div>
            )
          }}
        </For>
      </div>
    </Shell>
  )
}

/** Prompts folded away, by request id. Kept outside them so it survives switching chats. */
const [folded, setFolded] = createSignal<ReadonlySet<string>>(new Set())

/**
 * Accent dot: this is waiting on you. The header folds the prompt down to itself, so a long
 * one doesn't hide the chat you need to answer it. Open, it shrinks to fit what the composer
 * leaves of the chat pane: the body scrolls and the header and actions stay on screen, unless
 * there isn't even room for those, when the whole prompt scrolls.
 */
export function Shell(props: {
  id: string
  title: string
  subtitle?: string
  from?: string
  /** Given, an × beside the header puts the prompt away. */
  onDismiss?: () => void
  actions: JSX.Element
  children: JSX.Element
}) {
  const open = () => !folded().has(props.id)
  const toggle = () =>
    setFolded((set) => {
      const next = new Set(set)
      if (!next.delete(props.id)) next.add(props.id)
      return next
    })

  return (
    <div class="flex min-h-0 flex-col overflow-y-auto border border-edge text-message rounded-composer shadow-(--shadow-card)">
      <div class="flex shrink-0 items-center">
        <button onClick={toggle} title={open() ? 'Fold away' : 'Unfold'} class={`flex min-w-0 flex-1 items-center gap-2.5 p-4 text-left ${props.onDismiss ? 'pr-2' : ''}`}>
          <span class="size-1.5 shrink-0 rounded-full bg-accent" />
          <Show when={props.from}>
            <span class="shrink-0 text-fg-3">{props.from} ·</span>
          </Show>
          {/* A question can be long enough to wrap; a title with a subtitle stays whole and the subtitle gives way. */}
          <span class={`${props.subtitle ? 'shrink-0' : 'min-w-0'} font-medium`}>{props.title}</span>
          <Show when={props.subtitle}>
            <span class="min-w-0 truncate font-mono text-xs text-fg-3">{props.subtitle}</span>
          </Show>
          <ChevronDown class={`ml-auto size-3.5 shrink-0 text-fg-3 transition-transform ${open() ? '' : 'rotate-180'}`} />
        </button>
        <Show when={props.onDismiss}>
          {(dismiss) => (
            <GhostButton title="Dismiss" onClick={() => dismiss()()} class="mr-2.5">
              <X class="size-3.5" />
            </GhostButton>
          )}
        </Show>
      </div>
      <Show when={open()}>
        <div class="min-h-0 space-y-3 overflow-y-auto px-4">{props.children}</div>
        <div class="shrink-0 space-y-3 p-4 pt-3">{props.actions}</div>
      </Show>
    </div>
  )
}

function FeedbackInput(props: { value: string; onChange: (v: string) => void; placeholder: string }) {
  return (
    <textarea
      value={props.value}
      onInput={(e) => props.onChange(e.currentTarget.value)}
      placeholder={props.placeholder}
      rows={1}
      class={noteClass}
    />
  )
}
