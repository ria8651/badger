import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { projectsDir } from './sync.ts'

/** The longest a replay waits between two messages, however long the gap was: a turn waiting on the user, say. */
const MAX_GAP_MS = 5000

type Line = Record<string, unknown> & { type: string; timestamp?: string; message?: { content?: unknown } }

/**
 * A turn of a real chat played back as Claude Code streams it, for the fake (see fakeClaude.ts): the chat's own
 * messages and its subagents', merged in time order and spaced as they came, `speed` times as fast. A transcript
 * doesn't keep the stream, so the chat's own text, thinking and tool inputs stream again in the gap before each was
 * saved; subagents' messages come whole, as they do live. The turn's the first one that started a subagent, or the
 * `turn`th prompt's. Its ids are made new, so it can play again in the same chat. Stopped, the chat's calls still
 * running are cut off, as Claude Code does.
 */
export async function* replay(o: {
  session: string
  sessionId: string
  turn?: number
  speed: number
  stop: () => boolean
}): AsyncGenerator<SDKMessage> {
  const file = find(o.session)
  if (!file) throw new Error(`No transcript for ${o.session}`)
  const main = lines(file)
  const prompts = main.flatMap((l, i) => (isPrompt(l) ? [i] : []))
  const firstAgent = main.findIndex((l) => toolUses(l).some((b) => b.name === 'Agent' || b.name === 'Task'))
  if (o.turn === undefined && firstAgent < 0) throw new Error(`No subagents in ${o.session}; pick a turn with "turn N"`)
  const start = o.turn !== undefined ? prompts[o.turn - 1] : prompts.findLast((i) => i < firstAgent)
  if (start === undefined) throw new Error(`No such turn in ${o.session}`)
  const end = prompts.find((i) => i > start) ?? main.length
  const turn = main.slice(start + 1, end).filter((l) => l.type === 'assistant' || l.type === 'user')
  const from = time(main[start])
  // The last line with a time: some, like a title, have none.
  const until = Math.max(...main.slice(start, end).map(time))

  // Subagents' messages carry the call that started them, as they do live.
  const dir = file.replace(/\.jsonl$/, '/subagents')
  const sub: Line[] = []
  for (const name of existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.meta.json')) : []) {
    const meta = JSON.parse(readFileSync(join(dir, name), 'utf8')) as { toolUseId?: string }
    if (!meta.toolUseId) continue
    for (const l of lines(join(dir, name.replace(/\.meta\.json$/, '.jsonl')))) {
      if ((l.type === 'assistant' || l.type === 'user') && time(l) >= from && time(l) <= until) sub.push({ ...l, parent_tool_use_id: meta.toolUseId })
    }
  }

  const suffix = randomUUID().slice(0, 6)
  const fresh = (l: Line) => JSON.parse(JSON.stringify(l).replace(/\b((?:srv)?toolu_\w+|msg_\w+)/g, `$1_${suffix}`)) as Line
  const message = (l: Line): SDKMessage => {
    const { toolUseResult, ...rest } = l
    return {
      ...rest,
      parent_tool_use_id: rest.parent_tool_use_id ?? null,
      ...(toolUseResult === undefined ? {} : { tool_use_result: toolUseResult }),
      uuid: randomUUID(),
      session_id: o.sessionId,
    } as unknown as SDKMessage
  }
  const event = (event: unknown) => ({ type: 'stream_event', event, parent_tool_use_id: null, uuid: randomUUID(), session_id: o.sessionId }) as unknown as SDKMessage

  // What's played when: subagents' messages as they were saved, and the chat's own streamed in first, as they were.
  const timeline: { at: number; message: SDKMessage }[] = sub.map((l) => ({ at: time(l), message: message(fresh(l)) }))
  let open: { id: string; blocks: number } | undefined
  let last = from
  const close = (at: number) => {
    if (!open) return
    timeline.push({ at, message: event({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: {} }) }, { at, message: event({ type: 'message_stop' }) })
    open = undefined
  }
  for (const raw of turn) {
    const l = fresh(raw)
    const at = time(l)
    const blocks = Array.isArray(l.message?.content) ? (l.message.content as Block[]) : []
    const id = (l.message as { id?: string }).id
    if (l.type === 'assistant' && id && blocks.length === 1) {
      if (open?.id !== id) {
        close(last)
        open = { id, blocks: 0 }
        timeline.push({ at: last, message: event({ type: 'message_start', message: { id, type: 'message', role: 'assistant', model: 'replay', content: [], usage: {} } }) })
      }
      timeline.push(...streamed(blocks[0], open.blocks++, last, at).map((e) => ({ at: e.at, message: event(e.event) })))
    } else close(last)
    timeline.push({ at, message: message(l) })
    last = at
  }
  close(last)

  // Stable, so what was made in order at the same moment stays in order.
  timeline.sort((a, b) => a.at - b.at)
  /** The chat's own calls made and not yet answered, to cut off if it's stopped. */
  const running = new Set<string>()
  let at = from
  for (const t of timeline) {
    const wait = Math.min(MAX_GAP_MS, t.at - at) / o.speed
    at = t.at
    // In steps, so a stop lands soon even in a long gap.
    for (let left = wait; left > 0 && !o.stop(); left -= STOP_STEP_MS) await new Promise((r) => setTimeout(r, Math.min(left, STOP_STEP_MS)))
    if (o.stop()) return yield* cutOff(running, o.sessionId)
    const m = t.message as unknown as Line
    if (!m.parent_tool_use_id && (m.type === 'assistant' || m.type === 'user')) {
      for (const b of (Array.isArray(m.message?.content) ? m.message.content : []) as { type: string; id?: string; tool_use_id?: string }[]) {
        if (b.type === 'tool_use' && b.id) running.add(b.id)
        if (b.type === 'tool_result' && b.tool_use_id) running.delete(b.tool_use_id)
      }
    }
    yield t.message
  }
}

/** How often a replay waiting between messages checks whether it's been stopped. */
const STOP_STEP_MS = 50

/** Calls cut off by a stop, as Claude Code says it. */
function* cutOff(running: Set<string>, sessionId: string): Generator<SDKMessage> {
  for (const id of running) {
    yield {
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: '[Request interrupted by user for tool use]', is_error: true }] },
      parent_tool_use_id: null,
      uuid: randomUUID(),
      session_id: sessionId,
      tool_use_result: '[Request interrupted by user for tool use]',
    } as unknown as SDKMessage
  }
}

type Block = { type: string; text?: string; thinking?: string; id?: string; name?: string; input?: unknown }

/** How long a block takes to stream, per character: a little under Claude's pace, so it fits the gap it came in. */
const MS_PER_CHAR = 6

/** A block's stream events, spread over the end of the gap before it was saved, which is when it streamed. */
function streamed(b: Block, index: number, from: number, to: number): { at: number; event: unknown }[] {
  const kinds: Record<string, [unknown, string, (t: string) => unknown]> = {
    text: [{ type: 'text', text: '' }, b.text ?? '', (t) => ({ type: 'text_delta', text: t })],
    thinking: [{ type: 'thinking', thinking: '', signature: '' }, b.thinking ?? '', (t) => ({ type: 'thinking_delta', thinking: t })],
    tool_use: [{ type: 'tool_use', id: b.id, name: b.name, input: {} }, JSON.stringify(b.input ?? {}), (t) => ({ type: 'input_json_delta', partial_json: t })],
  }
  const kind = kinds[b.type]
  if (!kind) return []
  const [shell, text, delta] = kind
  const start = Math.max(from, to - text.length * MS_PER_CHAR)
  // A few characters at a time, but no more than a couple of hundred pieces.
  const size = Math.max(8, Math.ceil(text.length / 200))
  const pieces = Array.from({ length: Math.ceil(text.length / size) }, (_, i) => text.slice(i * size, (i + 1) * size))
  return [
    { at: start, event: { type: 'content_block_start', index, content_block: shell } },
    ...pieces.map((p, i) => ({ at: start + ((to - start) * (i + 1)) / (pieces.length + 1), event: { type: 'content_block_delta', index, delta: delta(p) } })),
    { at: to, event: { type: 'content_block_stop', index } },
  ]
}

/** A transcript by its path, or by its chat's session id. */
function find(session: string): string | undefined {
  if (session.endsWith('.jsonl')) return existsSync(session) ? session : undefined
  for (const project of readdirSync(projectsDir())) {
    const path = join(projectsDir(), project, `${session}.jsonl`)
    if (existsSync(path)) return path
  }
}

const lines = (path: string): Line[] =>
  readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Line)

const time = (l: Line | undefined) => (l?.timestamp ? Date.parse(l.timestamp) : 0)

const toolUses = (l: Line) => (Array.isArray(l.message?.content) ? (l.message.content as { type: string; name?: string }[]).filter((b) => b.type === 'tool_use') : [])

/** Something the user sent, which starts a turn: not a tool's result, nor something Claude Code added, like a stop. */
const isPrompt = (l: Line) => {
  if (l.type !== 'user' || l.isMeta || l.isSidechain) return false
  const content = l.message?.content
  const texts = typeof content === 'string' ? [content] : Array.isArray(content) ? content.filter((b: { type: string }) => b.type === 'text').map((b: { text?: string }) => b.text ?? '') : []
  return texts.some((t) => !t.startsWith('<') && !t.startsWith('[Request interrupted'))
}
