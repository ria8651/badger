import { For, Show, createSignal } from 'solid-js'
import { readWrapUp } from '../../shared/wrapUp.ts'
import { itemsFor, type Index, type Item } from '../transcript/model.ts'
import { Shell } from './PermissionPrompt.tsx'
import { Button } from './ui.tsx'

const DISMISSED_KEY = 'badger.dismissedNextSteps'
/** Enough to cover every chat still waiting on one; older ones are long answered. */
const KEEP = 200

function read(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? '[]')
    return Array.isArray(v) ? v : []
  } catch {
    return []
  }
}

const [dismissed, setDismissed] = createSignal<string[]>(read())
const dismiss = (id: string) => {
  const next = [...dismissed().filter((d) => d !== id), id].slice(-KEEP)
  localStorage.setItem(DISMISSED_KEY, JSON.stringify(next))
  setDismissed(next)
}

/** The box the chat's last turn ended with, while it's the last thing said and hasn't been dismissed or refused. */
export function pendingNextStep(index: Index): Extract<Item, { kind: 'wrapup' }> | undefined {
  const messages = index.groups.get('') ?? []
  let ended = false
  for (let i = messages.length - 1; i >= 0; i--) {
    const items = itemsFor(messages[i])
    // Something said since, or a later turn that ended without one, e.g. on a background task's notification.
    if (items.some((it) => it.kind === 'user' || (it.kind === 'result' && ended))) return undefined
    if (items.some((it) => it.kind === 'result')) ended = true
    const box = items.findLast((it) => it.kind === 'wrapup')
    if (!box) continue
    if (index.results.get(box.id)?.isError || dismissed().includes(box.id) || !readWrapUp(box.input).ask) return undefined
    return box
  }
  return undefined
}

/**
 * What Claude left for the user to decide, above the composer: where things stand, the question, and a button or
 * two that answer it in one press, Claude's pick first. Typing a reply answers it too, and × puts it away.
 */
export function NextStep(props: { item: Extract<Item, { kind: 'wrapup' }>; onReply: (text: string) => void }) {
  const box = () => readWrapUp(props.item.input)
  // One answer: a second click before the turn starts would queue another.
  const [sent, setSent] = createSignal(false)
  return (
    <Shell
      id={props.item.id}
      title={box().ask ?? ''}
      onDismiss={() => dismiss(props.item.id)}
      actions={
        <div class="flex flex-wrap gap-2 pt-1">
          <For each={box().replies}>
            {(label, i) => (
              <Button
                primary={i() === 0}
                disabled={sent()}
                onClick={() => {
                  setSent(true)
                  props.onReply(label)
                }}
              >
                {label}
              </Button>
            )}
          </For>
        </div>
      }
    >
      {/* Plain prose, as the tool asks for. */}
      <p class="whitespace-pre-wrap text-fg-2">{box().recap}</p>
    </Shell>
  )
}

/** In the transcript, once the user has spoken since: the question, and the button if one answered it. */
export function NextStepAsked(props: { input: Record<string, unknown>; answer?: string }) {
  return (
    <Show when={readWrapUp(props.input).ask}>
      {(ask) => (
        <p class="my-4 text-ui text-fg-3">
          {ask()}
          <Show when={props.answer}>
            <span class="text-fg-2"> → {props.answer}</span>
          </Show>
        </p>
      )}
    </Show>
  )
}
