/**
 * The next-step box: what Claude leaves at the end of a turn of work with the wrap_up tool. A short recap, and when
 * the turn leaves the user a decision, one question with a button or two that answer it. A click sends the button's
 * label as the user's next message, so answering takes one press.
 */

export const WRAP_UP_TOOL = 'wrap_up'
/** As Claude Code knows it: on the badger server (server/runner.ts). */
export const WRAP_UP_TOOL_NAME = `mcp__badger__${WRAP_UP_TOOL}`

export const RECAP_MAX = 300
export const ASK_MAX = 100
export const REPLIES_MAX = 2
export const LABEL_MAX = 24
export const LABEL_WORDS = 4

export interface WrapUp {
  recap: string
  /** The one decision left to the user; only with replies. */
  ask?: string
  /** Buttons answering it, the recommendation first. */
  replies: string[]
  /** Claude can't go on until it's answered. */
  blocked: boolean
}

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '')

/** A label a click can send: one that would run a command, or hides characters, can't be. */
export const sendable = (label: string) => label !== '' && !/^[/!]/.test(label) && !/[​-‍⁠︎️]/.test(label)

/** A call's input as the box shows it: a question only with buttons to answer it, and buttons only with one. */
export function readWrapUp(input: Record<string, unknown>): WrapUp {
  const actions = Array.isArray(input.actions) ? input.actions : []
  const labels = actions.map((a) => text(a && typeof a === 'object' ? (a as { label?: unknown }).label : a))
  const replies = [...new Set(labels.filter(sendable))].slice(0, REPLIES_MAX)
  const ask = text(input.ask)
  const shown = ask !== '' && replies.length > 0
  return { recap: text(input.recap), ask: shown ? ask : undefined, replies: shown ? replies : [], blocked: input.blocked === true }
}
