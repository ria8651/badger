import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Options, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { replay } from './fakeReplay.ts'

/**
 * A stand-in for Claude Code, for trying the transcript out with BADGER_FAKE_CLAUDE=1: each message sent plays a
 * scripted turn, streamed as Claude Code streams it, with nothing sent to a model. Text and thinking come token by
 * token, tool calls' inputs stream in, parallel calls' results arrive out of order, quick calls follow one
 * another faster than a row can open, and a screenshot comes back as an image while the turn carries on. What's sent
 * picks the turn: a number repeats its rounds that many times, "slow" stretches every pause, "parallel N" runs N calls
 * at once, "write" streams a long JSON input, a Write and an Edit instead, and "agents N" starts N subagents at once,
 * whose work comes in interleaved while their rows are open. "replay <session id or path>" plays back a turn of a real
 * chat, subagents and all (fakeReplay.ts): the first that started one, or with "turn N" the Nth, and "x4" plays it
 * four times as fast. Stop interrupts it as it would Claude, and a message sent while it works waits in the queue for
 * the next turn.
 *
 * Nothing's saved, so a fake chat lasts as long as the server. Asking how much of the plan is used, or anything else
 * that starts a Claude Code process of its own, still asks the real one.
 */
export function fakeQuery({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }): Query {
  const sessionId = (options?.sessionId ?? options?.resume ?? randomUUID()) as string
  const cwd = options?.cwd ?? process.cwd()
  let mode = options?.permissionMode ?? 'default'
  let model = options?.model ?? 'fake'
  let interrupted = false
  let closed = false

  async function* run(): AsyncGenerator<SDKMessage> {
    let first = true
    for await (const user of prompt) {
      if (closed) return
      // One sent while the last turn ran waited in the queue; Claude Code says when it takes it in.
      if (!first && user.uuid) yield { type: 'command_lifecycle', command_uuid: user.uuid, state: 'started' } as unknown as SDKMessage
      first = false
      interrupted = false
      const text = typeof user.message.content === 'string' ? user.message.content : user.message.content.map((b) => ('text' in b ? b.text : '')).join(' ')
      const turn = new Turn(sessionId, cwd, text, () => interrupted || closed)
      yield* turn.play({ mode, model })
    }
  }
  const messages = run()

  return Object.assign(messages, {
    interrupt: async () => void (interrupted = true),
    close: () => {
      closed = true
      void messages.return(undefined)
    },
    setPermissionMode: async (m: typeof mode) => ({ mode: (mode = m) }),
    setModel: async (m?: string) => void (model = m ?? 'fake'),
    stopTask: async () => {},
    backgroundTasks: async () => {},
    // A little used, so the context meter has something to show.
    getContextUsage: async () => ({
      totalTokens: 24_000,
      maxTokens: 200_000,
      rawMaxTokens: 200_000,
      percentage: 12,
      categories: [
        { name: 'Messages', tokens: 24_000, kind: 'used' },
        { name: 'Free space', tokens: 176_000, kind: 'free' },
      ],
    }),
    usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({ rate_limits_available: false, rate_limits: null, subscription_type: null }),
    initializationResult: async () => ({ models: [] }),
  }) as unknown as Query
}

const LOREM =
  'The transcript follows the bottom while this streams in, and stays put once you scroll up to read. Rows open as their calls run and fold once they finish, staying open long enough to read what they were. '

const THOUGHT =
  "So the scroll event can land after the content has grown back, which is why checking the height alone missed it. The guard has to go by what the reader did, not by what the numbers say.\n\nThat means a wheel up, keys and a drag count as the reader; anything else moving it up while it's stuck is the content's doing. Worth checking the quick calls next, since they fold faster than a frame or two.\n\n"

/** A screenshot, as an MCP tool's image comes back: inline, not at a URL. */
const SCREENSHOT = readFileSync(new URL('../docs/screenshots/chat.png', import.meta.url)).toString('base64')

const FILES = ['src/stickyScroll.ts', 'src/components/Chat.tsx', 'src/components/ToolCard.tsx', 'src/transcript/model.ts', 'server/session.ts', 'src/useChat.ts']

class Turn {
  private messageId = ''
  /** Calls made that haven't had their result yet. */
  private pending = new Map<string, Call>()
  private started = Date.now()
  private readonly rounds: number
  private readonly slow: number
  private readonly parallel: number
  private readonly write: boolean
  private readonly agents: number
  private readonly replay?: { session: string; turn?: number; speed: number }

  constructor(
    private sessionId: string,
    private cwd: string,
    text: string,
    private stop: () => boolean,
  ) {
    this.rounds = Math.min(20, Number(/\b(\d+)\b/.exec(text.replace(/(parallel|agents)\s+\d+/gi, ''))?.[1] ?? 2))
    this.slow = /\bslow\b/i.test(text) ? 4 : 1
    this.parallel = Math.max(1, Math.min(12, Number(/parallel\s+(\d+)/i.exec(text)?.[1] ?? 4)))
    this.write = /\bwrite\b/i.test(text)
    this.agents = Math.min(12, Number(/\bagents\s+(\d+)/i.exec(text)?.[1] ?? 0))
    const session = /\breplay\s+(\S+)/i.exec(text)?.[1]
    const turn = /\bturn\s+(\d+)/i.exec(text)?.[1]
    if (session) this.replay = { session, turn: turn ? Number(turn) : undefined, speed: Number(/\bx(\d+(?:\.\d+)?)\b/.exec(text)?.[1] ?? 1) }
  }

  /**
   * Subagents run in parallel, in the foreground: each one's messages come whole (Claude Code doesn't stream a
   * subagent's text), interleaved with the others', a step every so often, until each hands back its report.
   */
  private async *subagents(): AsyncGenerator<SDKMessage> {
    yield* this.say('text', `Starting ${this.agents} agents at once.`)
    const calls = Array.from({ length: this.agents }, (_, i): Call => ({
      id: toolId(),
      name: 'Agent',
      input: {
        description: `Look into part ${i + 1}`,
        subagent_type: i % 2 ? 'Explore' : 'general-purpose',
        prompt: `Find out how part ${i + 1} of the scrolling works, and report back what you find.`,
      },
      output: '',
    }))
    yield* this.callAll(calls)
    const agents = calls.map((c, i) => ({ c, n: i + 1, taskId: `a${randomUUID().replaceAll('-', '').slice(0, 16)}`, steps: this.rounds * 2 + i, done: 0 }))
    for (const a of agents) {
      yield this.system({ subtype: 'task_started', task_id: a.taskId, tool_use_id: a.c.id, description: a.c.input.description, task_type: 'local_agent' })
    }
    let tick = 0
    while (agents.some((a) => a.done <= a.steps)) {
      for (const a of agents) {
        if (this.stop()) return
        if (a.done > a.steps || (tick + agents.indexOf(a)) % 2) continue
        await this.pause(120)
        if (a.done === a.steps) {
          a.done++
          const report = `Part ${a.n} checked: ${LOREM}`
          a.c.output = [{ type: 'text', text: report }, { type: 'text', text: `agentId: ${a.taskId}` }]
          yield this.system({ subtype: 'task_notification', task_id: a.taskId, tool_use_id: a.c.id, status: 'completed', summary: report, usage: { total_tokens: 12_000, tool_uses: a.steps } })
          yield this.result(a.c)
          continue
        }
        const step = this.call(a.done + agents.indexOf(a))
        step.parent = a.c.id
        yield this.assistant([{ type: 'text', text: `Step ${a.done + 1}: checking ${FILES[a.done % FILES.length]}.\n\n${a.done % 3 ? '' : THOUGHT}` }], a.c.id)
        yield this.assistant([{ type: 'tool_use', id: step.id, name: step.name, input: step.input }], a.c.id)
        this.pending.set(step.id, step)
        await this.pause(80)
        yield this.result(step)
        a.done++
        yield this.system({ subtype: 'task_progress', task_id: a.taskId, tool_use_id: a.c.id, description: `Checking ${FILES[a.done % FILES.length]}`, usage: { total_tokens: a.done * 1500, tool_uses: a.done } })
      }
      tick++
    }
  }

  /**
   * A long MCP input, then a file written and edited: code highlighted as it streams in, a few characters at a time
   * as Claude's arrive.
   */
  private async *writes(): AsyncGenerator<SDKMessage> {
    const code = readFileSync(new URL('../src/highlight.ts', import.meta.url), 'utf8')
    const path = `${this.cwd}/src/scratch.ts`
    for (const c of [
      { id: toolId(), name: 'mcp__fake__evaluate_script', input: { pageId: 2, function: code.slice(0, 2500), waitForStableDom: false }, output: 'Script ran on page' },
      { id: toolId(), name: 'Write', input: { file_path: path, content: code }, output: `File created successfully at: ${path}` },
      { id: toolId(), name: 'Edit', input: { file_path: path, old_string: code.slice(0, 600), new_string: code.slice(0, 1800) }, output: 'The file has been updated.' },
    ]) {
      if (this.stop()) return
      yield* this.callAll([c], 15, 6)
      await this.pause(200)
      yield this.result(c)
    }
  }

  async *play(o: { mode: string; model: string }): AsyncGenerator<SDKMessage> {
    yield this.system({ subtype: 'init', cwd: this.cwd, model: o.model, permissionMode: o.mode, tools: [], mcp_servers: [] })
    if (this.replay) {
      try {
        yield* replay({ ...this.replay, sessionId: this.sessionId, stop: this.stop })
      } catch (e) {
        yield* this.say('text', `Couldn't replay that: ${(e as Error).message}`)
      }
    }
    else yield* this.steps()
    if (this.stop()) return yield* this.interrupted()
    yield this.ended('success')
  }

  private async *steps(): AsyncGenerator<SDKMessage> {
    const stop = this.stop
    yield* this.say('thinking', 'Working out what to look at first, then reading a few files at once to see how the scrolling hangs together.')
    if (this.write) return yield* this.writes()
    if (this.agents) {
      yield* this.subagents()
      if (this.stop()) return
      return yield* this.say('text', `## Done\n\n${LOREM.repeat(2)}`)
    }
    for (let round = 0; round < this.rounds && !stop(); round++) {
      yield* this.say('text', `Round ${round + 1}: reading ${this.parallel} things at once.`)
      // Parallel calls: one message's calls stream in together, then their results come back out of order.
      const calls = Array.from({ length: this.parallel }, (_, i) => this.call(i))
      yield* this.callAll(calls)
      const order = calls.map((c, i) => ({ c, at: 200 + ((i * 7919) % 5) * 250 })).sort((a, b) => a.at - b.at)
      let waited = 0
      for (const { c, at } of order) {
        if (stop()) break
        await this.pause(at - waited)
        waited = at
        yield this.result(c)
      }
      yield* this.say('thinking', THOUGHT)
      // Quick calls one after another, each over before its row could settle.
      for (let i = 0; i < 4 && !stop(); i++) {
        if (i === 2) yield* this.say('thinking', 'Two more to check.')
        const c = { id: toolId(), name: 'Grep', input: { pattern: `quick${i}`, path: 'src' }, output: `src/file${i}.ts:${i + 1}: quick${i}` }
        yield* this.callAll([c], 15)
        await this.pause(60)
        if (stop()) return
        yield this.result(c)
      }
      // An image, then more streaming after it: the thumbnail should stay as it is while the rest arrives.
      const shot = {
        id: toolId(),
        name: 'mcp__fake__take_screenshot',
        input: { pageId: 1 },
        output: [
          { type: 'text', text: 'Took a screenshot of the page' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: SCREENSHOT } },
        ],
      }
      yield* this.callAll([shot], 15)
      await this.pause(150)
      if (stop()) return
      yield this.result(shot)
    }
    yield* this.say('thinking', 'That covers it. Writing it up: what changed, then what to watch for.')
    yield* this.say('text', `## Done\n\n${LOREM.repeat(3)}\n\n- One thing\n- Another thing\n- A third, rather longer, so it wraps across the column on a narrow pane.\n\n${LOREM}`)
  }

  /** Stopped, as Claude Code says it: the calls still running cut off, then the turn. */
  private async *interrupted(): AsyncGenerator<SDKMessage> {
    for (const c of this.pending.values()) yield this.result(c, '[Request interrupted by user for tool use]')
    yield this.user('[Request interrupted by user]')
    yield this.ended('error_during_execution')
  }

  private ended(subtype: 'success' | 'error_during_execution'): SDKMessage {
    const ok = subtype === 'success'
    return {
      type: 'result',
      subtype,
      is_error: !ok,
      num_turns: 1,
      ...(ok ? { result: 'Done' } : {}),
      duration_ms: Date.now() - this.started,
      duration_api_ms: 0,
      total_cost_usd: 0,
      usage: { input_tokens: 1200, output_tokens: 800, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      modelUsage: {},
      permission_denials: [],
      uuid: randomUUID(),
      session_id: this.sessionId,
    } as unknown as SDKMessage
  }

  private call(i: number): Call {
    const file = FILES[i % FILES.length]
    const kind = i % 3
    if (kind === 0) return { id: toolId(), name: 'Read', input: { file_path: `${this.cwd}/${file}` }, output: numbered(40 + i * 10) }
    if (kind === 1) return { id: toolId(), name: 'Grep', input: { pattern: 'sticky', path: 'src', output_mode: 'content' }, output: FILES.map((f, n) => `${f}:${n * 13 + 4}: sticky`).join('\n') }
    return { id: toolId(), name: 'Bash', input: { command: `ls -la ${file.split('/')[0]}`, description: `List ${file.split('/')[0]}` }, output: numbered(12 + i) }
  }

  /** Text or thinking, streamed token by token, then the message it makes. */
  private async *say(type: 'text' | 'thinking', text: string): AsyncGenerator<SDKMessage> {
    if (this.stop()) return
    yield* this.start()
    yield this.event({ type: 'content_block_start', index: 0, content_block: type === 'text' ? { type, text: '' } : { type, thinking: '', signature: '' } })
    for (const piece of text.match(/\S+\s*/g) ?? []) {
      await this.pause(18)
      yield this.event({ type: 'content_block_delta', index: 0, delta: type === 'text' ? { type: 'text_delta', text: piece } : { type: 'thinking_delta', thinking: piece } })
      if (this.stop()) return
    }
    yield this.event({ type: 'content_block_stop', index: 0 })
    yield this.assistant([type === 'text' ? { type, text } : { type, thinking: text, signature: '' }])
    yield* this.end()
  }

  /** One message's tool calls, each one's input streaming in before the next starts. */
  private async *callAll(calls: Call[], step = 30, size = 12): AsyncGenerator<SDKMessage> {
    if (this.stop()) return
    yield* this.start()
    for (const [index, c] of calls.entries()) {
      yield this.event({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: c.id, name: c.name, input: {} } })
      const json = JSON.stringify(c.input)
      for (let at = 0; at < json.length; at += size) {
        await this.pause(step)
        yield this.event({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: json.slice(at, at + size) } })
        if (this.stop()) return
      }
      yield this.event({ type: 'content_block_stop', index })
      this.pending.set(c.id, c)
      yield this.assistant([{ type: 'tool_use', id: c.id, name: c.name, input: c.input }])
    }
    yield* this.end('tool_use')
  }

  private async *start(): AsyncGenerator<SDKMessage> {
    this.messageId = `msg_fake_${randomUUID()}`
    yield this.event({ type: 'message_start', message: { id: this.messageId, type: 'message', role: 'assistant', model: 'fake', content: [], usage: {} } })
  }

  private async *end(stop = 'end_turn'): AsyncGenerator<SDKMessage> {
    yield this.event({ type: 'message_delta', delta: { stop_reason: stop }, usage: {} })
    yield this.event({ type: 'message_stop' })
  }

  private result(c: Call, cut?: string): SDKMessage {
    this.pending.delete(c.id)
    return {
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: c.id, content: cut ?? c.output, ...(cut ? { is_error: true } : {}) }] },
      parent_tool_use_id: c.parent ?? null,
      uuid: randomUUID(),
      session_id: this.sessionId,
      tool_use_result: cut ?? c.output,
    } as unknown as SDKMessage
  }

  private user(text: string): SDKMessage {
    return { type: 'user', message: { role: 'user', content: [{ type: 'text', text }] }, parent_tool_use_id: null, uuid: randomUUID(), session_id: this.sessionId } as unknown as SDKMessage
  }

  /** One of Claude's messages, or with `parent`, one of the subagent's that call started. */
  private assistant(content: unknown[], parent?: string): SDKMessage {
    const id = parent ? `msg_fake_${randomUUID()}` : this.messageId
    return {
      type: 'assistant',
      message: { id, type: 'message', role: 'assistant', model: 'fake', content, stop_reason: null, usage: { input_tokens: 0, output_tokens: 0 } },
      parent_tool_use_id: parent ?? null,
      uuid: randomUUID(),
      session_id: this.sessionId,
    } as unknown as SDKMessage
  }

  private event(event: unknown): SDKMessage {
    return { type: 'stream_event', event, parent_tool_use_id: null, uuid: randomUUID(), session_id: this.sessionId } as unknown as SDKMessage
  }

  private system(fields: Record<string, unknown>): SDKMessage {
    return { type: 'system', uuid: randomUUID(), session_id: this.sessionId, ...fields } as unknown as SDKMessage
  }

  private pause(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms * this.slow))
  }
}

interface Call {
  id: string
  name: string
  input: Record<string, unknown>
  output: string | unknown[]
  /** The subagent call it was made in. */
  parent?: string
}

const toolId = () => `toolu_fake_${randomUUID().replaceAll('-', '').slice(0, 20)}`
const numbered = (n: number) => Array.from({ length: n }, (_, i) => `${String(i + 1).padStart(4)}\tline ${i + 1} of the file, with some text on it`).join('\n')
