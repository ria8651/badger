import { randomUUID } from 'node:crypto'
import type { Readable } from 'node:stream'
import type { WebSocket } from 'ws'
import { commentsMessage, splitComments } from '../../shared/comments.ts'
import { splitUploads, uploadsMessage } from '../../shared/uploads.ts'
import { chatMatches, searchWords } from '../../shared/chatSearch.ts'
import { projectOf } from '../../shared/cardTree.ts'
import { folderLabelOf, within } from '../../shared/folders.ts'
import { SIDE_NOTE, renderMoveNote, splitMoveNote } from '../../shared/forkNote.ts'
import {
  LOCAL_MACHINE,
  NO_ATTACHMENTS,
  NO_DRAFT,
  changeDraft,
  hasAttachments,
  type ChatCommand,
  type ChatCommandReply,
  type ClientEvent,
  type Draft,
  type DraftChange,
  type DraftComment,
  type ImageAttachment,
  type MovedFolder,
  type PermissionMode,
  type ServerEvent,
  type ArchivedPage,
  type SessionSummary,
  type SendingMessage,
  type StartAt,
  type Upload,
  type WireMessage,
} from '../../shared/protocol.ts'
import type { Analytics, EventFields } from '../analytics.ts'
import type { Attention } from '../attention.ts'
import type { ChatInfo } from '../boardTools.ts'
import type { Board } from '../board.ts'
import type { ChatMeta } from '../chatMeta.ts'
import type { Actor, Database } from '../db.ts'
import { BadRequest, absolutePath, badRequest, message } from '../errors.ts'
import { busyForkPoint, forkTranscript } from '../fork.ts'
import type { Connection, Machines } from '../machines.ts'
import type { ChatPlacement } from '../placement.ts'
import { reviewPrompt } from '../reviewGuide.ts'
import { IDLE, type LiveSnapshot, type TranscriptLines } from '../runnerProtocol.ts'
import { suggestTitle } from '../titles.ts'
import { externalizeImages } from '../transcriptImages.ts'
import type { SDKSessionInfo } from '@anthropic-ai/claude-agent-sdk'
import { titleOf, transcriptModel, type Transcripts } from '../transcripts.ts'
import { CHAT_ID, type Route } from './http.ts'
import type { HeldUploads } from './uploads.ts'
import { debounced, type Viewers } from './viewers.ts'

/** How long the chat list waits on a machine to say which folders are gone, or which git roots they're in. */
const GONE_TIMEOUT_MS = 3000
/** How long a machine's answer about a folder being gone is used for, rather than asking again on every list. */
const GONE_TTL_MS = 30 * 1000
/** A running chat's transcript changes the list (its time, now and then its title) at most this often; starting and stopping show at once. */
const LIVE_LIST_MS = 15 * 1000
/**
 * How long opening a chat waits on its machine before showing what the hub
 * has. A laptop gone to sleep can leave its connection half-open, answering
 * nothing until the ping drops it.
 */
const QUICK_TIMEOUT_MS = 10 * 1000
/** How many archived chats a page has, unless it asks for fewer. */
const ARCHIVED_PAGE = 50
/** Most archived chats a page can ask for: the sidebar asks for as many as it has listed, to check them again. */
const ARCHIVED_MAX = 10_000
/**
 * How long a chat's ended turn goes unread before it's recapped. Read before then, the user was there for it; much
 * later, the chat's cached context may have expired, and recapping it would mean paying for the whole conversation again.
 */
const RECAP_AFTER_MS = 2 * 60 * 1000
/** Most recaps made for a chat while it stays unread. */
const RECAPS_UNREAD = 3

/** Changes made through the REST API and WebSocket, i.e. by someone in the browser. */
const UI: Actor = { source: 'ui' }

/** What a browser asks of one chat. */
export type ChatEvent = Extract<
  ClientEvent,
  { type: 'send' | 'draft' | 'unqueue' | 'interrupt' | 'stop_task' | 'background_task' | 'set_mode' | 'set_model' | 'permission' | 'answer_draft' | 'plan_draft' }
>

export interface ChatDeps {
  db: Database
  board: Board
  meta: ChatMeta
  transcripts: Transcripts
  machines: Machines
  placement: ChatPlacement
  viewers: Viewers
  attention: Attention
  analytics: Analytics
  uploads: HeldUploads
  /** Where one-off model calls, like suggesting a title, run. */
  scratchDir: string
  /** Tells every tab to fetch the chat list again, shortly; each fetch asks every machine about its folders. */
  listChanged: () => void
  cardsChanged: () => void
}

/**
 * Chats as browsers see them: the list, what a viewer is shown when it opens
 * one and as it changes, and what they ask of it. Each chat runs on its
 * machine's runner, which has its live process; the hub has its transcript,
 * its draft and its place on the board, so a chat can be read, and its draft
 * kept, while its machine is away.
 */
export class Chats {
  /** Per tab and chat, the number of the last snapshot asked for. */
  private snapshotsAsked = new WeakMap<WebSocket, Map<string, number>>()
  /** Per runner connection, which folders it said were gone, and when. */
  private goneAnswers = new WeakMap<Connection, Map<string, { gone: boolean; at: number }>>()
  /** Per live chat, how many of its turns had ended when the hub last heard. */
  private turnsSeen = new Map<string, number>()
  /**
   * What was typed and the comments that went with a message, by its chat and text as sent, so that a queued one taken
   * back to edit gives them back as they were, not as the message they were made into. The last few only.
   */
  private composed = new Map<string, { note: string; comments: DraftComment[] }>()
  /** Per chat, its last message on its way to its machine, which the next waits for. */
  private sends = new Map<string, Promise<void>>()
  /** Per chat, its messages waiting on files going to its machine, their own or an earlier one's. */
  private sending = new Map<string, SendingMessage[]>()
  /** Files being taken from browsers, by the chat they're for. */
  private taking = new Map<{ discarded: boolean }, string>()
  /**
   * By machine, the git root of each folder it was asked about: what it said, kept while it's offline so
   * its chats' panels still have a home; or the question, while it's out, so a folder is asked once.
   */
  private rootAnswers = new Map<string, Map<string, string | Promise<string | undefined>>>()
  /** By machine, folders it didn't answer for lately, and when: not waited on again for GONE_TTL_MS. */
  private rootMisses = new Map<string, Map<string, number>>()
  /** Diff reviews being started, by machine and folder. */
  private reviewsStarting = new Map<string, Promise<{ sessionId: string }>>()
  /** Chats whose history grew with no live process, whose viewers get it again. */
  private stale = new Set<string>()
  /** Chats whose turn ended, waiting to see if it's read before they're recapped. */
  private recapTimers = new Map<string, NodeJS.Timeout>()
  private readonly soonListChanged: () => void
  private readonly liveListChanged: () => void
  private readonly resendStale: () => void

  constructor(private d: ChatDeps) {
    this.soonListChanged = debounced(d.listChanged, 1000)
    this.liveListChanged = debounced(d.listChanged, LIVE_LIST_MS)
    this.resendStale = debounced(() => {
      for (const id of this.stale) for (const ws of d.viewers.of(id)) void this.snapshot(ws, id)
      this.stale.clear()
    }, 500)
  }

  // ── The list ──

  /**
   * The chats the browser keeps up to date: every one that isn't archived, and every one on a card, archived or not, so
   * a card shows all of its own. Other archived chats are fetched a page at a time: see archived.
   */
  async list(): Promise<SessionSummary[]> {
    const archived = this.d.meta.archivedIds()
    const onCards = new Set(this.d.board.cards().flatMap((c) => c.sessionIds))
    const leaveOut = (id: string) => archived.has(id) && !onCards.has(id)
    return this.summarize(await this.infos(leaveOut), leaveOut)
  }

  /**
   * Archived chats, newest first: in a project, or on no card, if asked, and matching a search if there is one. `limit`
   * of them, after the one `after` names, with how many there are in all and where the next page starts. Side chats are
   * left out, as they're under their chat.
   */
  async archived(opts: { project?: number | 'none'; query?: string; limit: number; after?: string }): Promise<ArchivedPage> {
    const { board, meta, machines } = this.d
    const archived = meta.archivedIds()
    const side = meta.sideChats()
    const cards = board.cards()
    const cardOf = new Map(cards.flatMap((c) => c.sessionIds.map((id) => [id, c] as const)))
    const projectOfChat = (id: string) => {
      const card = cardOf.get(id)
      return card && projectOf(cards, card.id)
    }
    const scratch = new Set([this.d.scratchDir, ...machines.list().flatMap((m) => (m.scratchDir ? [m.scratchDir] : []))])
    const words = searchWords(opts.query ?? '')
    const all = (await this.infos((id) => !archived.has(id) || side.has(id)))
      .filter((s) => {
        const project = projectOfChat(s.sessionId)
        if (opts.project === 'none' ? cardOf.has(s.sessionId) : opts.project !== undefined && project?.id !== opts.project) return false
        const folder = s.cwd && folderLabelOf(s.cwd, scratch.has(s.cwd))
        return chatMatches(words, { title: titleOf(s) || 'Untitled', folder, card: cardOf.get(s.sessionId), project })
      })
      // Ties broken by id, so the order, and with it where a page starts, is the same every time.
      .sort((a, b) => b.lastModified - a.lastModified || (a.sessionId < b.sessionId ? -1 : 1))
    // Named by the last chat on the page before rather than counted, so chats added above don't shift the pages.
    const cursor = (s: SDKSessionInfo) => `${s.lastModified}:${s.sessionId}`
    const [time, id] = opts.after?.split(':') ?? []
    const start = opts.after === undefined ? 0 : all.findIndex((s) => s.lastModified < Number(time) || (s.lastModified === Number(time) && s.sessionId > id))
    const from = start < 0 ? all.length : start
    const page = all.slice(from, from + opts.limit)
    return {
      sessions: await this.summarize(page),
      total: all.length,
      ...(page.length && from + page.length < all.length ? { next: cursor(page[page.length - 1]) } : {}),
    }
  }

  /**
   * One chat, as the list has it, archived or not, then its side chats, for its panel: an archived chat's may not be in
   * the list either. Not a child chat, which isn't listed but shows inside the chat that started it.
   */
  async withSideChats(sessionId: string): Promise<SessionSummary[]> {
    const { meta } = this.d
    if (meta.parentOf(sessionId)) return []
    const ids = [sessionId, ...[...meta.sideChats()].flatMap(([id, s]) => (s.parent === sessionId ? [id] : []))]
    const infos = await Promise.all(ids.map((id) => this.infoNow(id)))
    // Not the side chats unless there's the chat.
    return infos[0] ? this.summarize(infos.filter((i) => !!i)) : []
  }

  /** Every folder a chat on a machine has run in, archived ones' too, with when it was last used there. */
  async foldersUsed(machine: string): Promise<Map<string, number>> {
    const { machines, placement } = this.d
    const infos = await this.infos(() => false)
    const where = placement.machinesOf(infos.map((s) => s.sessionId))
    const used = new Map<string, number>()
    for (const s of infos) {
      // A live chat may have moved into a worktree since its transcript was last written.
      const cwd = machines.live(s.sessionId)?.cwd ?? s.cwd
      if ((where.get(s.sessionId) ?? LOCAL_MACHINE) !== machine || !cwd) continue
      used.set(cwd, Math.max(s.lastModified, used.get(cwd) ?? 0))
    }
    // Less those that are gone, e.g. removed worktrees, as far as the machine has said.
    const gone = await this.goneFolders([...used.keys()].map((cwd) => ({ machine, cwd })))
    for (const cwd of gone.get(machine) ?? []) used.delete(cwd)
    return used
  }

  /**
   * Moves a folder on a machine, or catches up with one moved by hand (see moveFolder): its chats are pointed at where
   * it is now, as are the folder list, drafts and forks that were to start there.
   */
  async moveFolder(runner: Connection, from: string, to: string): Promise<MovedFolder> {
    const chats = await this.chatsIn(runner.id, from)
    const done = await runner.remote.moveFolder(from, to, chats)
    this.d.machines.moveFolder(runner.id, from, to)
    this.d.meta.moveFolder(runner.id, from, to)
    this.forgetFolder(runner.id, from)
    this.soonListChanged()
    // Their transcripts say where they are now, but those that had a process may not have been sent them again.
    for (const id of chats) if (this.d.viewers.of(id).length) this.stale.add(id)
    this.resendStale()
    return done
  }

  /** The chats on a machine, child chats included, that ran in a folder or inside it, as far as the hub knows. */
  async chatsIn(machine: string, dir: string): Promise<string[]> {
    const { machines, placement } = this.d
    const infos = await this.d.transcripts.list(() => false)
    const where = placement.machinesOf(infos.map((s) => s.sessionId))
    return infos.flatMap((s) => {
      const cwd = machines.live(s.sessionId)?.cwd ?? s.cwd
      return (where.get(s.sessionId) ?? LOCAL_MACHINE) === machine && cwd && within(cwd, dir) ? [s.sessionId] : []
    })
  }

  /** Every chat with a transcript, newest first, less those left out and child chats, which show inside the chat that started them. */
  private async infos(leaveOut: (id: string) => boolean): Promise<SDKSessionInfo[]> {
    const children = new Set(this.d.meta.allChildren().map((c) => c.sessionId))
    return this.whereNow(await this.d.transcripts.list((id) => children.has(id) || leaveOut(id)))
  }

  /** One chat's info, in the folder it's in now: see whereNow. */
  private async infoNow(id: string): Promise<SDKSessionInfo | undefined> {
    const info = await this.d.transcripts.info(id)
    return info && (await this.whereNow([info]))[0]
  }

  /**
   * Chats that went into a worktree that's since been removed, e.g. merged, are where they started again: that's
   * where Claude Code resumes them. Their transcripts can't say so, as it was done from outside them.
   */
  private async whereNow(infos: SDKSessionInfo[]): Promise<SDKSessionInfo[]> {
    const { machines, placement, transcripts } = this.d
    const started = transcripts.startedIn()
    const moved = infos.filter((s) => s.cwd && started.has(s.sessionId) && !machines.live(s.sessionId))
    if (!moved.length) return infos
    const where = placement.machinesOf(moved.map((s) => s.sessionId))
    const gone = await this.goneFolders(moved.map((s) => ({ machine: where.get(s.sessionId), cwd: s.cwd! })))
    return infos.map((s) => (s.cwd && gone.get(where.get(s.sessionId) ?? '')?.has(s.cwd) ? { ...s, cwd: started.get(s.sessionId) } : s))
  }

  /**
   * Chats as the browser lists them. With `leaveOut`, it's the whole list: brand-new chats with no transcript yet are
   * added, and drafts that haven't started, less those it leaves out.
   */
  private async summarize(listed: SDKSessionInfo[], leaveOut?: (id: string) => boolean): Promise<SessionSummary[]> {
    const { meta, machines, placement } = this.d
    const children = meta.allChildren()
    const childIds = new Set(children.map((c) => c.sessionId))
    const nested = (id: string) => {
      const running = [
        ...(machines.live(id)?.agents ?? []),
        ...children.filter((c) => c.parentId === id && machines.live(c.sessionId)?.running).map((c) => ({ toolUseId: c.toolUseId, title: childTitle(c.kind), sessionId: c.sessionId })),
      ]
      return running.length ? { nested: running } : {}
    }
    const side = meta.sideChats()
    const under = (id: string) => {
      const s = side.get(id)
      return s ? { sideOf: s.parent, forkedAt: s.at } : {}
    }
    const archived = meta.archivedIds()
    const reviews = meta.reviewIds()
    const recaps = meta.recaps()
    const where = placement.machinesOf(listed.map((s) => s.sessionId))
    const gone = await this.goneFolders(listed.flatMap((s) => (s.cwd && !machines.live(s.sessionId) ? [{ machine: where.get(s.sessionId), cwd: s.cwd }] : [])))
    const summaries: SessionSummary[] = listed.map((s) => {
      const machine = where.get(s.sessionId)
      const live = machines.live(s.sessionId)
      return {
        id: s.sessionId,
        title: titleOf(s) || 'Untitled',
        // A live chat may have moved into a worktree since its transcript was last written.
        cwd: live?.cwd ?? s.cwd,
        machine,
        lastModified: s.lastModified,
        running: !!live?.running,
        ...(live?.running && live.since ? { runningSince: live.since } : {}),
        // Out of date once it's working again.
        ...(recaps.has(s.sessionId) && !live?.running ? { recap: recaps.get(s.sessionId) } : {}),
        archived: archived.has(s.sessionId),
        gone: !live && !!s.cwd && !!gone.get(machine ?? '')?.has(s.cwd),
        ...(reviews.has(s.sessionId) ? { review: true } : {}),
        ...under(s.sessionId),
        ...nested(s.sessionId),
      }
    })
    // A brand-new live session may not have a transcript here yet.
    for (const runner of leaveOut ? machines.online() : []) {
      for (const live of runner.live.values()) {
        if (childIds.has(live.id) || leaveOut!(live.id) || summaries.some((s) => s.id === live.id)) continue
        summaries.unshift({
          id: live.id,
          title: reviews.has(live.id) ? 'Guided review' : 'New chat',
          cwd: live.cwd,
          machine: runner.id,
          lastModified: Date.now(),
          running: live.running,
          archived: archived.has(live.id),
          ...(reviews.has(live.id) ? { review: true } : {}),
          ...under(live.id),
          ...nested(live.id),
        })
      }
    }
    // A chat with something typed in it is marked, and one that hasn't started is listed for it, to be picked up again.
    // Not one that doesn't say where it will run: those are from before drafts did, left in new chats long gone.
    const drafts = meta.typedDrafts()
    const placed = placement.machinesOf(drafts.map((d) => d.sessionId))
    const byId = new Map(summaries.map((s) => [s.id, s]))
    for (const d of drafts) {
      const listed = byId.get(d.sessionId)
      if (listed) listed.draft = true
      else if (leaveOut && d.start && !placed.has(d.sessionId) && !leaveOut(d.sessionId)) {
        summaries.push({
          id: d.sessionId,
          title: draftTitle(d.text, d.images > 0, d.upload),
          cwd: d.start?.cwd,
          machine: d.start?.machine,
          lastModified: d.updatedAt,
          running: false,
          archived: false,
          unstarted: true,
          draft: true,
        })
      }
    }
    // A working chat writes to its transcript all the time, so it's placed by when it started working instead: it moves
    // up once when its turn starts and once when it ends, rather than with every line. The runner's clock might be ahead.
    const position = (s: SessionSummary) => (s.runningSince ? Math.min(s.runningSince, Date.now()) : s.lastModified)
    if (leaveOut) summaries.sort((a, b) => position(b) - position(a))
    // Sent with the list so a chat's panels are known before it's opened, not looked up after.
    // A chat with no machine on record is the hub's, as the browser takes it to be.
    const roots = await Promise.all(summaries.map((s) => s.cwd && this.workspaceRoot(s.machine ?? LOCAL_MACHINE, s.cwd)))
    return summaries.map((s, i) => ({ ...s, root: roots[i] || undefined }))
  }

  /** The workspace (git root) of a folder on a machine, if it has said. */
  private async workspaceRoot(machine: string, cwd: string): Promise<string | undefined> {
    let answers = this.rootAnswers.get(machine)
    if (!answers) this.rootAnswers.set(machine, (answers = new Map()))
    let misses = this.rootMisses.get(machine)
    if (!misses) this.rootMisses.set(machine, (misses = new Map()))
    const known = answers.get(cwd)
    if (known !== undefined) return known
    const runner = this.d.machines.get(machine)
    if (!runner || Date.now() - (misses.get(cwd) ?? 0) < GONE_TTL_MS) return undefined
    const asking = runner
      .within(GONE_TIMEOUT_MS)
      .workspaceRoot(cwd)
      .catch(() => undefined)
      .then((root) => {
        if (root) answers.set(cwd, root)
        else (answers.delete(cwd), misses.set(cwd, Date.now()))
        return root
      })
    answers.set(cwd, asking)
    return asking
  }

  /** What the board says about these chats, wherever they run. */
  async info(ids: string[]): Promise<ChatInfo[]> {
    const { machines, placement } = this.d
    const where = placement.machinesOf(ids)
    return Promise.all(
      [...new Set(ids)].map(async (id) => {
        const info = await this.infoNow(id)
        const machine = where.get(id)
        return { id, title: titleOf(info), cwd: machines.live(id)?.cwd ?? info?.cwd, machine, machineName: machine && machines.name(machine) }
      }),
    )
  }

  /**
   * Which of these folders are gone, by machine, asking each connected machine
   * once about those it hasn't answered for lately. Offline machines' folders
   * can't be checked, so they aren't.
   */
  private async goneFolders(folders: { machine?: string; cwd: string }[]): Promise<Map<string, Set<string>>> {
    const byMachine = new Map<string, Set<string>>()
    for (const f of folders) if (f.machine) byMachine.set(f.machine, (byMachine.get(f.machine) ?? new Set()).add(f.cwd))
    const out = new Map<string, Set<string>>()
    const now = Date.now()
    await Promise.all(
      [...byMachine].map(async ([machine, dirs]) => {
        const runner = this.d.machines.get(machine)
        if (!runner) return
        let answers = this.goneAnswers.get(runner)
        if (!answers) this.goneAnswers.set(runner, (answers = new Map()))
        for (const [dir, a] of answers) if (now - a.at > GONE_TTL_MS) answers.delete(dir)
        const ask = [...dirs].filter((d) => !answers.has(d))
        if (ask.length) {
          const gone = await runner.within(GONE_TIMEOUT_MS).inaccessible(ask).catch(() => undefined)
          // No answer isn't an answer: asked again next time.
          if (gone) for (const d of ask) answers.set(d, { gone: gone.includes(d), at: now })
        }
        out.set(machine, new Set([...dirs].filter((d) => answers.get(d)?.gone)))
      }),
    )
    return out
  }

  /** A folder was just removed: asked about again on the next list, rather than shown as there until its answer expires. */
  forgetFolder(machine: string, dir: string): void {
    const runner = this.d.machines.get(machine)
    if (runner) this.goneAnswers.get(runner)?.delete(dir)
  }

  // ── Viewing ──

  async subscribe(ws: WebSocket, sessionId: string): Promise<void> {
    this.d.viewers.watch(ws, sessionId)
    await this.snapshot(ws, sessionId)
    // After the snapshot: it can mean starting a process, which shouldn't hold up the transcript.
    this.sendContext(sessionId, ws)
  }

  /** A machine's runner connected or went: its chats' viewers start again from a snapshot, running, read-only, or back again. */
  machineChanged(machine: string): void {
    for (const sessionId of this.d.viewers.watched()) {
      if (this.d.placement.machineOf(sessionId) !== machine) continue
      for (const ws of this.d.viewers.of(sessionId)) void this.snapshot(ws, sessionId)
    }
  }

  /** Tells one viewer, or all of them, how full the chat's context is. With `record`, it's kept for analytics too. */
  sendContext(sessionId: string, ws?: WebSocket, record = false): void {
    this.d.machines
      .runnerFor(sessionId)
      ?.remote.contextUsage(sessionId)
      .then((u) => {
        if (!u) return
        if (record) this.d.analytics.event('context', { sessionId, data: { ...u } })
        const event: ServerEvent = { type: 'context', sessionId, usage: u }
        if (ws) this.d.viewers.send(ws, event)
        else this.d.viewers.publish(event)
      })
      .catch((err) => console.error(`Reading context usage for ${sessionId} failed:`, message(err)))
  }

  /**
   * Sends a viewer the chat's history and, if it's live, its process's state.
   * The history comes from the hub's copy of the transcript; the process adds
   * its own turns, which may be newer. The live part is taken last and sent the
   * moment it arrives, so the chat's events after it reach the viewer after it.
   * Only the newest snapshot asked for is sent: an older one can finish later,
   * e.g. failing on a connection its runner has just replaced.
   */
  private async snapshot(ws: WebSocket, sessionId: string): Promise<void> {
    const { meta, transcripts, machines, placement, viewers } = this.d
    let asked = this.snapshotsAsked.get(ws)
    if (!asked) this.snapshotsAsked.set(ws, (asked = new Map()))
    const n = (asked.get(sessionId) ?? 0) + 1
    asked.set(sessionId, n)
    const draft = meta.draft(sessionId)
    const children = meta.children(sessionId)
    const started = meta.startedBy(sessionId)
    const parent = started && { id: started.parentId, toolUseId: started.toolUseId, title: childTitle(started.kind) }
    const machine = placement.machineOf(sessionId)
    const [history, info] = machine ? await Promise.all([transcripts.transcript(sessionId), this.infoNow(sessionId)]) : [[], undefined]
    const runner = machine ? machines.get(machine) : undefined
    const base = { type: 'snapshot' as const, sessionId, machine, draft, children, sending: this.sending.get(sessionId) ?? [], ...(parent ? { parent } : {}) }
    /** Folders that are gone of those it may be in: its transcript's, and its process's as last heard, which may have just closed. */
    let goneDirs: string[] = []
    const gone = (cwd?: string) => !!cwd && goneDirs.includes(cwd)
    const done = (live: LiveSnapshot | null) => {
      if (asked.get(sessionId) !== n) return
      if (!live) {
        return viewers.send(ws, { ...IDLE, ...base, messages: externalizeImages(sessionId, history), model: transcriptModel(history), cwd: info?.cwd, gone: gone(info?.cwd) })
      }
      // History holds earlier processes' turns; the live list holds this process's, in order. Of those, the ones
      // already copied here came as just their ids.
      const copies = new Map(history.map((m) => [m.uuid, m]))
      const own = live.messages.flatMap((m) => (m.type === 'known' ? (copies.get(m.uuid) ?? []) : [m]))
      const seen = new Set(own.map((m) => m.uuid))
      const messages = [...history.filter((m) => !seen.has(m.uuid) && !seen.has(m.after_uuid as string)), ...own]
      // The runner's answer goes first, so it can't say which chat this is.
      // The process's newest messages may not have been copied here yet, and their images can't be served until they are.
      // An idle process's folder can go from under it too, e.g. moved by hand; one that's working is left to say so itself.
      const idleGone = !live.running && gone(live.cwd) ? { gone: true } : {}
      viewers.send(ws, { ...live, ...base, ...idleGone, messages: externalizeImages(sessionId, messages, (uuid) => transcripts.hasImageEntry(sessionId, uuid)) })
    }
    if (!runner) return done(null)
    const dirs = [...new Set([info?.cwd, machines.live(sessionId)?.cwd].filter((d): d is string => !!d))]
    if (dirs.length) goneDirs = await runner.within(QUICK_TIMEOUT_MS).inaccessible(dirs).catch(() => [])
    // A runner slow to answer doesn't hold up the history; its answer, when it comes, puts the live part right.
    let shown = false
    const slow = setTimeout(() => ((shown = true), done(null)), QUICK_TIMEOUT_MS)
    runner.liveSnapshot(sessionId, history.flatMap((m) => (m.uuid ? [m.uuid] : [])), (err, live) => {
      clearTimeout(slow)
      if (!err) done(live ?? null)
      else if (!shown) done(null)
    })
  }

  // ── What browsers ask of a chat ──

  async handle(ws: WebSocket, event: ChatEvent): Promise<void> {
    const { meta, viewers } = this.d
    this.track(ws, event)
    const remote = this.d.machines.runnerFor(event.sessionId)?.remote
    // On the chat's machine. One that's on none has no process to ask.
    const command = <C extends ChatCommand>(sessionId: string, c: C) => remote?.command(sessionId, c) as Promise<ChatCommandReply<C['type']>> | undefined
    switch (event.type) {
      case 'send':
        return this.send(ws, event)
      case 'draft': {
        const { type, sessionId, ...change } = event
        return this.editDraft(sessionId, change, ws)
      }
      case 'unqueue': {
        const message = await command(event.sessionId, { type: 'unqueue', id: event.id })
        if (!message || !event.edit) return
        // Back into the composer, ahead of anything typed since, in every tab; its comments as comments, if the hub
        // still knows them, else only what was typed.
        const saved = meta.draft(event.sessionId)
        const key = `${event.sessionId}\0${message.text}`
        const made = this.composed.get(key)
        this.composed.delete(key)
        const sent = splitUploads(message.text)
        const typed = made?.note ?? splitComments(sent.text).text
        const comments = [...(made?.comments ?? []), ...(saved.attachments.comments ?? []).filter((c) => !made?.comments.some((m) => m.id === c.id))]
        return this.editDraft(event.sessionId, {
          text: [typed, saved.text].filter(Boolean).join('\n\n'),
          attachments: {
            ...saved.attachments,
            pastes: [...message.pastes, ...saved.attachments.pastes],
            images: [...message.images, ...saved.attachments.images],
            comments: comments.length ? comments : undefined,
          },
          uploads: [...sent.uploads.map((u) => ({ id: randomUUID(), ...u })), ...saved.uploads],
        })
      }
      case 'interrupt':
        // Stopping a chat stops whatever it's waiting on too. Children run on their parent's machine.
        await Promise.all([event.sessionId, ...Object.values(meta.children(event.sessionId))].map((id) => command(id, { type: 'interrupt' })))
        return
      // Drafts of an answer are shown to the chat's other viewers; the one answering already has them.
      case 'answer_draft':
      case 'plan_draft': {
        const { sessionId, ...c } = event
        if (await command(sessionId, c)) viewers.toChat(sessionId, event, { except: ws })
        return
      }
      default: {
        const { sessionId, ...c } = event
        return command(sessionId, c)
      }
    }
  }

  /** What the user asked of a chat, for analytics. Drafts are left out: they're keystrokes, and a tab's activity counts those. */
  private track(ws: WebSocket, event: ChatEvent): void {
    const { analytics, viewers, machines, placement } = this.d
    const tab = viewers.identity(ws)
    const from: EventFields = { actor: UI, client: tab?.client, tab: tab?.tab, sessionId: event.sessionId }
    const live = machines.live(event.sessionId)
    switch (event.type) {
      case 'send': {
        const placed = placement.machineOf(event.sessionId)
        return analytics.event('chat.send', {
          ...from,
          machine: placed ?? (event.machine || LOCAL_MACHINE),
          data: {
            chars: event.text.length,
            lines: event.text ? event.text.split('\n').length : 0,
            pastes: event.pastes?.length ?? 0,
            pasteChars: event.pastes?.reduce((n, p) => n + p.length, 0) ?? 0,
            images: event.images?.length ?? 0,
            uploads: event.uploads?.length ?? 0,
            slash: /^\/\S/.test(event.text) ? event.text.split(/\s/, 1)[0] : undefined,
            new: !placed,
            live: !!live,
            running: !!live?.running,
            waiting: !!live?.waiting,
            mode: event.mode,
            model: event.model,
            cwd: placed ? undefined : event.cwd,
            worktree: placed ? undefined : event.worktree,
          },
        })
      }
      case 'interrupt':
        return analytics.event('chat.interrupt', { ...from, data: { running: !!live?.running, waiting: !!live?.waiting } })
      case 'unqueue':
        return analytics.event('chat.unqueue', { ...from, data: { edit: !!event.edit } })
      case 'stop_task':
        return analytics.event('chat.stop_task', { ...from, data: { taskId: event.taskId } })
      case 'background_task':
        return analytics.event('chat.background_task', { ...from, data: { toolUseId: event.toolUseId } })
      case 'set_mode':
        return analytics.event('chat.set_mode', { ...from, data: { mode: event.mode, running: !!live?.running } })
      case 'set_model':
        return analytics.event('chat.set_model', { ...from, data: { model: event.model, running: !!live?.running } })
      case 'permission':
        return analytics.event('permission.answer', {
          ...from,
          data: { requestId: event.requestId, decision: event.decision, messageChars: event.message?.length, edited: !!event.updatedInput },
        })
    }
  }

  /**
   * Sends a message to a chat's machine, after any sent before it from any tab. Its files go there first, which can take
   * a while: the tab's other events for the chat don't wait for that, and its viewers are shown it's on its way.
   */
  private async send(ws: WebSocket, event: Extract<ChatEvent, { type: 'send' }>): Promise<void> {
    const { meta, machines, placement, attention, viewers } = this.d
    const { sessionId, text: note, pastes = [], images = [], comments = [] } = event
    const held = meta.draft(sessionId).uploads
    const uploads = held.filter((u) => event.uploads?.includes(u.id))
    // Its files had gone already, e.g. with the same message sent twice.
    if (event.uploads?.length && !uploads.length && !note && !pastes.length && !images.length && !comments.length) return
    machines.require(placement.machineOf(sessionId) ?? (event.machine || LOCAL_MACHINE))
    // Comments go ahead of what was typed, each under what it's on.
    const written = commentsMessage(comments, note, { guided: meta.isReview(sessionId) })
    // Picking an archived chat back up brings it back to the sidebar.
    meta.setArchived(sessionId, false, UI)
    // Answering a chat is reading it.
    if (attention.mark(sessionId, false)) {
      const tab = viewers.identity(ws)
      this.d.analytics.event('chat.seen', { actor: UI, client: tab?.client, tab: tab?.tab, sessionId, data: { by: 'send' } })
    }
    // Sending empties the composer in every tab, not just the one that sent. Where a new chat starts is settled now.
    this.editDraft(sessionId, { ...NO_DRAFT, uploads: held.filter((u) => !uploads.includes(u)), start: null }, ws)
    // That tab leaves its files for the hub to take.
    if (uploads.length) viewers.send(ws, { type: 'draft', sessionId, uploads: meta.draft(sessionId).uploads })

    const before = this.sends.get(sessionId)
    const run = (before ?? Promise.resolve()).then(() => this.deliver(event, written, uploads))
    const settled = run.then(
      () => {},
      () => {},
    )
    this.sends.set(sessionId, settled)
    void settled.then(() => this.sends.get(sessionId) === settled && this.sends.delete(sessionId))
    if (!before && !uploads.length) return run

    const waiting: SendingMessage = { id: randomUUID(), text: written, pastes, images, uploads }
    this.setSending(sessionId, [...(this.sending.get(sessionId) ?? []), waiting])
    void run
      .catch((err) => viewers.toChat(sessionId, { type: 'error', sessionId, error: message(err) }))
      .then(() => this.setSending(sessionId, (this.sending.get(sessionId) ?? []).filter((m) => m !== waiting)))
  }

  private setSending(sessionId: string, messages: SendingMessage[]): void {
    if (messages.length) this.sending.set(sessionId, messages)
    else this.sending.delete(sessionId)
    this.d.viewers.toChat(sessionId, { type: 'sending', sessionId, messages })
  }

  /** Puts a message's files on the chat's machine, then sends it, starting the chat if it hasn't. It goes back in the draft if it can't be sent. */
  private async deliver(event: Extract<ChatEvent, { type: 'send' }>, written: string, uploads: Upload[]): Promise<void> {
    const { meta, machines, placement } = this.d
    const { sessionId, text: note, pastes = [], images = [], comments = [] } = event
    // A chat stays where it started; a new one goes where it was asked to.
    const placed = placement.machineOf(sessionId)
    const machine = placed ?? (event.machine || LOCAL_MACHINE)
    placement.assign(sessionId, machine)
    // A chat that's run before resumes where it was, except a fork going into a new worktree.
    const fork = placed ? meta.forkStart(sessionId) : undefined
    const where = placed ? { cwd: fork?.cwd, worktree: fork?.worktree } : { cwd: event.cwd, worktree: event.worktree }
    let reached = false
    try {
      const { remote } = machines.require(machine)
      // The message says where its files are there.
      const text = uploadsMessage(written, await this.d.uploads.deliver(uploads, remote))
      if (comments.length) {
        this.composed.set(`${sessionId}\0${text}`, { note, comments })
        if (this.composed.size > 100) this.composed.delete(this.composed.keys().next().value!)
      }
      reached = true
      await remote.send(sessionId, { ...where, mode: event.mode, model: event.model, review: meta.isReview(sessionId) || undefined }, text, pastes, images)
      if (fork) meta.forkStarted(sessionId)
      this.d.uploads.drop(uploads)
    } catch (err) {
      // Turned away, or never sent, so it never started: it can go elsewhere. Anything else, e.g. the connection dropping, it may have.
      if (!placed && (!reached || err instanceof BadRequest)) placement.unassign(sessionId, machine)
      // The message goes back in the composer, ahead of anything typed since; for a chat that's still to start, with
      // where it was to. Its comments go back as comments.
      const start = placement.machineOf(sessionId) ? undefined : { machine, cwd: event.cwd, worktree: event.worktree !== undefined }
      const { text, attachments, uploads: since } = meta.draft(sessionId)
      const left = [...comments, ...(attachments.comments ?? []).filter((c) => !comments.some((s) => s.id === c.id))]
      this.editDraft(sessionId, {
        text: [note, text].filter(Boolean).join('\n\n'),
        attachments: { pastes: [...pastes, ...attachments.pastes], images: [...images, ...attachments.images], comments: left.length ? left : undefined },
        uploads: [...uploads, ...since],
        start,
      })
      throw err
    }
  }

  /** Takes a file attached to a chat's draft, and shows it there. */
  private async upload(sessionId: string, name: string, body: Readable): Promise<Upload> {
    const taking = { discarded: false }
    this.taking.set(taking, sessionId)
    const upload = await this.d.uploads.take(name, body).finally(() => this.taking.delete(taking))
    if (taking.discarded) {
      this.d.uploads.drop([upload])
      throw new BadRequest('The draft it was for has been discarded')
    }
    this.editDraft(sessionId, { uploads: [...this.d.meta.draft(sessionId).uploads, upload] })
    return upload
  }

  private removeUpload(sessionId: string, id: string): void {
    const { uploads } = this.d.meta.draft(sessionId)
    this.editDraft(sessionId, { uploads: uploads.filter((u) => u.id !== id) })
    this.d.uploads.drop(uploads.filter((u) => u.id === id))
  }

  /**
   * Changes parts of a chat's draft and shows them to its viewers, but for `from`, the one that changed them, which
   * has them. A chat that hasn't started is listed while something's typed in it, under the start of what is.
   */
  private editDraft(sessionId: string, change: DraftChange, from?: WebSocket): void {
    const { meta, placement, viewers } = this.d
    const saved = meta.draft(sessionId)
    const next = changeDraft(saved, change)
    if (sameDraft(saved, next)) return
    meta.setDraft(sessionId, next)
    viewers.toChat(sessionId, { type: 'draft', sessionId, ...change }, { except: from })
    // A chat that's started is marked while something's typed in it, which can wait.
    if (placement.machineOf(sessionId)) return void (typed(saved) !== typed(next) && this.liveListChanged())
    const [was, is] = [listing(saved), listing(next)]
    // Coming and going shows at once, as does moving it, which is picked; a new title from typing can wait, as a running chat's does.
    if (!was !== !is || (is && !sameStart(saved.start, next.start))) this.soonListChanged()
    else if (was !== is) this.liveListChanged()
  }

  /** Empties a chat's draft. One that hasn't started is gone then, so it comes off its card too. */
  private discardDraft(sessionId: string): void {
    const { board, meta, placement } = this.d
    const { uploads } = meta.draft(sessionId)
    for (const [t, id] of this.taking) if (id === sessionId) t.discarded = true
    this.editDraft(sessionId, { ...NO_DRAFT, start: null })
    this.d.uploads.drop(uploads)
    if (placement.machineOf(sessionId)) return
    const card = board.cardOf(sessionId)
    if (card && board.unlinkSession(card.id, sessionId, UI)) this.d.cardsChanged()
  }

  /**
   * Copies a chat as a new one, up to the end of the turn `at` (or all of it),
   * on the same card. It can go to another folder or runner, or into a new
   * worktree made when it first runs; then Claude is told it moved, with its
   * first message. Files stay where they are. The copy is made here, so the
   * chat's own machine needn't be online, and written on the one it goes to.
   */
  async fork(id: string, body: { at?: unknown; machine?: unknown; cwd?: unknown; worktree?: unknown; draft?: unknown }): Promise<{ sessionId: string }> {
    if (body.at !== undefined && typeof body.at !== 'string') throw new BadRequest('at must be a message id')
    if (body.draft !== undefined && typeof body.draft !== 'string') throw new BadRequest('draft must be a string')
    if (body.worktree !== undefined && typeof body.worktree !== 'string') throw new BadRequest('worktree must be a string')
    return { sessionId: await this.copy(id, { at: body.at, machine: body.machine, cwd: body.cwd, worktree: body.worktree, draft: body.draft }) }
  }

  /**
   * Points a chat at another folder on its machine, e.g. one started in the wrong place. Nothing on disk moves, so
   * Claude is told on its next turn, as a fork that moved is. Moved again before then, it's told from where it was first.
   */
  async move(id: string, body: { cwd?: unknown }): Promise<void> {
    const { meta, machines, placement } = this.d
    if (typeof body.cwd !== 'string') throw new BadRequest('cwd is required')
    const to = absolutePath(body.cwd)
    if (meta.parentOf(id)) throw new BadRequest('This chat runs in the folder of the chat that started it')
    const machine = placement.machineOf(id)
    const from = machines.live(id)?.cwd ?? (await this.infoNow(id))?.cwd
    if (!machine || !from) throw new BadRequest("This chat hasn't been saved yet, so it can't be moved")
    if (from === to) throw new BadRequest("That's where it is already")
    const runner = machines.require(machine)
    if ((await runner.remote.inaccessible([to])).length) throw new BadRequest(`${to} isn't a folder Badger can open`)
    // Its child and side chats run where it does, so they go too.
    const under = [
      ...meta.allChildren().flatMap((c) => (c.parentId === id ? [c.sessionId] : [])),
      ...[...meta.sideChats()].flatMap(([side, s]) => (s.parent === id ? [side] : [])),
    ]
    await runner.remote.moveChat([id, ...under], to)
    const here = machines.name(machine)
    // A fork yet to start in a new worktree starts it in the new folder, and is told so.
    meta.moveForkStart(id, to)
    const waiting = splitMoveNote(meta.forkNote(id) ?? '').move
    const first = waiting?.from ?? { machine: here, cwd: from }
    const worktree = waiting?.to.worktree
    const back = !worktree && first.machine === here && first.cwd === to
    meta.setMoveNote(id, back ? undefined : renderMoveNote({ from: first, to: { machine: here, cwd: to, worktree }, moved: waiting ? waiting.moved : true }))
    // Those under it are told too, unless something else is waiting to be said first, e.g. that a side chat is one.
    for (const u of under) if (!meta.forkNote(u)) meta.setMoveNote(u, renderMoveNote({ from: { machine: here, cwd: from }, to: { machine: here, cwd: to }, moved: true }))
    this.d.analytics.event('chat.move', { actor: UI, sessionId: id, data: { under: under.length } })
    this.soonListChanged()
    // Their transcripts say where they are now, but those that had a process may not have been sent again.
    for (const c of [id, ...under]) if (this.d.viewers.of(c).length) this.stale.add(c)
    this.resendStale()
  }

  /**
   * Starts a side chat (/btw): a fork of the chat in its own folder, on its
   * own machine, kept under it rather than on its card or in the sidebar.
   * What Claude was sent stays the same, so the side chat's first turn reads
   * the chat's cached prompt rather than paying for it again. A chat that's
   * mid-turn is forked where its last request ended. With `text`, that's sent
   * straight away, in the mode and model asked for: the parent's.
   */
  async btw(id: string, body: { text?: unknown; pastes?: unknown; images?: unknown; uploads?: unknown; mode?: unknown; model?: unknown }): Promise<{ sessionId: string }> {
    const { meta, transcripts, machines, placement } = this.d
    if (body.text !== undefined && typeof body.text !== 'string') throw new BadRequest('text must be a string')
    if (meta.sideChats().has(id)) throw new BadRequest("A side chat can't have side chats of its own")
    const at = machines.live(id)?.running ? busyForkPoint((await transcripts.store.load({ projectKey: '', sessionId: id })) ?? []) : undefined
    const text = body.text?.trim()
    // Named for what it asks, so its parent's side chats can be told apart: not what it's about, if that's tagged with it.
    const asks = text && splitComments(text).text
    const title = asks ? (asks.length > 60 ? `${asks.slice(0, 59).trimEnd()}…` : asks).replace(/\s+/g, ' ') : 'Side chat'
    const sessionId = await this.copy(id, { at, side: true, title })
    if (text) {
      const pastes = Array.isArray(body.pastes) ? (body.pastes as string[]) : []
      const images = Array.isArray(body.images) ? (body.images as ImageAttachment[]) : []
      const opts = { mode: body.mode as PermissionMode | undefined, model: body.model as string | undefined }
      const { remote } = machines.require(placement.machineOf(sessionId)!)
      // Typed in its parent's composer, so they're in its draft.
      const ids = Array.isArray(body.uploads) ? body.uploads : []
      const held = meta.draft(id).uploads
      const uploads = held.filter((u) => ids.includes(u.id))
      if (uploads.length) this.editDraft(id, { uploads: held.filter((u) => !uploads.includes(u)) })
      try {
        await remote.send(sessionId, opts, uploadsMessage(text, await this.d.uploads.deliver(uploads, remote)), pastes, images)
      } catch (err) {
        if (uploads.length) this.editDraft(id, { uploads: [...uploads, ...meta.draft(id).uploads] })
        throw err
      }
      this.d.uploads.drop(uploads)
    }
    return { sessionId }
  }

  /** Copies a chat as a new one: see fork and btw. */
  private async copy(
    id: string,
    o: { at?: string; machine?: unknown; cwd?: unknown; worktree?: string; draft?: string; side?: boolean; title?: string },
  ): Promise<string> {
    const { db, board, meta, transcripts, machines, placement } = this.d
    const info = await this.infoNow(id)
    const fromMachine = placement.machineOf(id)
    const fromCwd = machines.live(id)?.cwd ?? info?.cwd
    if (!info || !fromMachine || !fromCwd) throw new BadRequest("This chat hasn't been saved yet, so it can't be forked")
    const to = machines.fromRequest(o.machine ?? fromMachine)
    const cwd = o.cwd === undefined ? fromCwd : absolutePath(o.cwd)
    const worktree = o.worktree
    const moved = to.id !== fromMachine || cwd !== fromCwd || worktree !== undefined
    const title = o.title ?? `${(titleOf(info) || 'Untitled').replace(/ \(fork\)$/, '')} (fork)`
    const fork = await forkTranscript(transcripts.store, transcripts.subagentFiles(id), id, { at: o.at, title, cwd: moved ? cwd : undefined }).catch((err) => {
      // The turn's last messages may not have been copied here yet.
      throw new BadRequest(`Couldn't fork it: ${message(err)}`)
    })
    const note = moved
      ? renderMoveNote({ from: { machine: machines.name(fromMachine), cwd: fromCwd }, to: { machine: to.name, cwd, worktree: worktree !== undefined || undefined } })
      : o.side
        ? SIDE_NOTE
        : undefined
    // A side chat is found through its parent, so it isn't put on the card.
    const card = o.side ? undefined : board.cardOf(id)
    db.transaction(() => {
      placement.assign(fork.sessionId, to.id)
      meta.addFork({ sessionId: fork.sessionId, sourceId: id, cwd, worktree, note })
      if (o.side) meta.addSideChat(fork.sessionId, id)
      // e.g. the message to edit and send again.
      if (o.draft) meta.setDraft(fork.sessionId, { text: o.draft, attachments: NO_ATTACHMENTS, uploads: [] })
    })
    try {
      for (const file of fork.files) await to.remote.importTranscript(fork.sessionId, cwd, file)
    } catch (err) {
      db.transaction(() => {
        placement.unassign(fork.sessionId, to.id)
        meta.removeFork(fork.sessionId)
        meta.removeSideChat(fork.sessionId)
        meta.setDraft(fork.sessionId, NO_DRAFT)
      })
      throw err
    }
    if (card) {
      board.linkSession(card.id, fork.sessionId, UI)
      this.d.cardsChanged()
    }
    this.d.analytics.event('chat.fork', {
      actor: UI,
      sessionId: fork.sessionId,
      machine: to.id,
      data: { from: id, fromMachine, at: o.at, moved, worktree: worktree !== undefined, draft: !!o.draft, side: !!o.side },
    })
    this.d.listChanged()
    return fork.sessionId
  }

  /**
   * A diff review of a folder's changes: the open one there, or a new review chat in it, on `card` if given and
   * otherwise the card of the chat it was started `from`. It's told what that chat (or, if it has nothing in it yet,
   * the folder's latest) was asked, so its guide knows what the changes are for.
   */
  review(body: { cwd?: unknown; machine?: unknown; from?: unknown; card?: unknown }): Promise<{ sessionId: string }> {
    const cwd = absolutePath(body.cwd)
    const runner = this.d.machines.fromRequest(body.machine)
    if (body.card !== undefined && typeof body.card !== 'number') throw new BadRequest('card must be a card id')
    // One start at a time per folder: a second (a double click, another tab) gets the same review chat, not one of its own.
    const key = `${runner.id}\0${cwd}`
    let starting = this.reviewsStarting.get(key)
    if (!starting) {
      starting = this.startReview(cwd, runner, body).finally(() => this.reviewsStarting.delete(key))
      this.reviewsStarting.set(key, starting)
    }
    return starting
  }

  private async startReview(cwd: string, runner: Connection, body: { from?: unknown; card?: unknown }): Promise<{ sessionId: string }> {
    const { db, board, meta, transcripts, placement } = this.d
    // Newest first.
    const here = (await this.list()).filter((s) => s.cwd === cwd && (s.machine ?? LOCAL_MACHINE) === runner.id && !s.archived)
    const open = here.find((s) => s.review)
    if (open) return { sessionId: open.id }
    const from = here.find((s) => s.id === body.from && !s.review) ?? here.find((s) => !s.review && !s.sideOf)
    const prompt = reviewPrompt(from ? askedIn(await transcripts.transcript(from.id).catch(() => [])) : [])
    const sessionId = randomUUID()
    db.transaction(() => {
      placement.assign(sessionId, runner.id)
      meta.addReview({ sessionId, sourceId: from?.id ?? '' })
    })
    const card = typeof body.card === 'number' ? board.card(body.card) : from && board.cardOf(from.id)
    if (card) {
      board.linkSession(card.id, sessionId, UI)
      this.d.cardsChanged()
    }
    try {
      await runner.remote.send(sessionId, { cwd, mode: 'auto', review: true }, prompt, [], [])
    } catch (err) {
      // Turned away, so it never started: nothing of it is kept. Anything else, e.g. the connection dropping, it may have.
      if (err instanceof BadRequest) {
        db.transaction(() => {
          placement.unassign(sessionId, runner.id)
          meta.removeReview(sessionId)
        })
        if (card) {
          board.unlinkSession(card.id, sessionId, UI)
          this.d.cardsChanged()
        }
      }
      throw err
    }
    this.d.listChanged()
    return { sessionId }
  }

  /** The list, and archive, draft, title, fork and side chat routes. Archiving only hides a chat; its transcript is left alone. */
  routes(): Route[] {
    const { board, meta, transcripts, machines, placement } = this.d
    const path = (action: string) => new RegExp(`^/api/sessions/${CHAT_ID}/${action}$`)
    return [
      ['GET', '/api/sessions', async () => [200, await this.list()]],
      [
        'GET',
        '/api/sessions/archived',
        async ({ url }) => {
          const q = url.searchParams
          const limit = Number(q.get('limit') ?? ARCHIVED_PAGE)
          const project = q.get('project')
          return [
            200,
            await this.archived({
              project: project === 'none' ? 'none' : project ? Number(project) : undefined,
              query: q.get('q') ?? undefined,
              limit: Number.isInteger(limit) ? Math.min(Math.max(limit, 0), ARCHIVED_MAX) : ARCHIVED_PAGE,
              after: q.get('after') ?? undefined,
            }),
          ]
        },
      ],
      [
        'GET',
        new RegExp(`^/api/sessions/${CHAT_ID}$`),
        async ({ params: [id] }) => {
          const found = await this.withSideChats(id)
          return found.length ? [200, found] : [404, { error: 'No such chat' }]
        },
      ],
      ['POST', path('fork'), async ({ params: [id], json }) => [201, await this.fork(id, await json())]],
      ['POST', path('move'), async ({ params: [id], json }) => (await this.move(id, await json()), [204, null])],
      ['POST', '/api/reviews', async ({ json }) => [200, await this.review(await json())]],
      ['POST', path('btw'), async ({ params: [id], json }) => [201, await this.btw(id, await json())]],
      ['POST', path('archive'), ({ params: [id] }) => (meta.setArchived(id, true, UI), [204, null])],
      ['DELETE', path('archive'), ({ params: [id] }) => (meta.setArchived(id, false, UI), [204, null])],
      [
        'POST',
        path('uploads'),
        async ({ params: [id], url, body }) => {
          const name = url.searchParams.get('name')
          if (!name) throw new BadRequest('name is required')
          return [201, await this.upload(id, name, body)]
        },
      ],
      ['DELETE', path(`uploads/${CHAT_ID}`), ({ params: [id, upload] }) => (this.removeUpload(id, upload), [204, null])],
      ['DELETE', path('draft'), ({ params: [id] }) => (this.discardDraft(id), [204, null])],
      // The title goes in the transcript, on the chat's machine, where the CLI's /resume sees it too. It comes back with the transcript.
      [
        'PUT',
        path('title'),
        async ({ params: [id], json }) => {
          const { title } = await json()
          if (typeof title !== 'string' || !title.trim()) throw new BadRequest('title is required')
          const machine = placement.machineOf(id)
          if (!machine) return [404, { error: 'No such chat' }]
          await machines.require(machine).remote.rename(id, title.trim())
          this.d.analytics.event('chat.rename', { actor: UI, sessionId: id, data: { chars: title.trim().length } })
          return [204, null]
        },
      ],
      [
        'POST',
        path('title/suggest'),
        async ({ params: [id] }) => {
          const info = await transcripts.info(id)
          if (!info) return [404, { error: 'No such chat' }]
          return [200, { title: await suggestTitle(id, titleOf(info) || '', board.cardOf(id), this.d.scratchDir, transcripts.store).catch(badRequest) }]
        },
      ],
    ]
  }

  // ── What runners tell the hub ──

  /** A turn ended. */
  turnEnded(sessionId: string, turns: number, queued: boolean): void {
    this.turnsSeen.set(sessionId, turns)
    this.d.attention.turnEnded(sessionId, queued)
    this.sendContext(sessionId, undefined, true)
    if (!queued) this.recapLater(sessionId)
  }

  /**
   * The last recap is out of date now, though it's kept; a new one is made if the turn that just ended goes unread a
   * while. Not for child chats, which are read in their parent, or side chats, which are read beside it.
   */
  private recapLater(sessionId: string): void {
    clearTimeout(this.recapTimers.get(sessionId))
    this.recapTimers.delete(sessionId)
    if (this.d.meta.staleRecap(sessionId)) this.soonListChanged()
    if (this.d.meta.parentOf(sessionId) || this.d.meta.sideChats().has(sessionId)) return
    const timer = setTimeout(() => {
      this.recapTimers.delete(sessionId)
      void this.recap(sessionId).catch((err) => console.error(`Recapping ${sessionId} failed:`, message(err)))
    }, RECAP_AFTER_MS)
    timer.unref()
    this.recapTimers.set(sessionId, timer)
  }

  private async recap(sessionId: string): Promise<void> {
    const { meta } = this.d
    const live = this.d.machines.live(sessionId)
    const unreadSince = meta.unreadSince(sessionId)
    if (!live || live.running || live.waiting || unreadSince === undefined || meta.archivedIds().has(sessionId)) return
    // A chat nobody's reading, e.g. one working through a loop, would pay for a recap every turn. These few cover coming back to it.
    if (meta.recapsSince(sessionId, unreadSince) >= RECAPS_UNREAD) return
    const text = await this.d.machines.runnerFor(sessionId)?.remote.recap(sessionId)
    // Read, or another turn ended, while it was being written.
    if (typeof text !== 'string' || !text || this.recapTimers.has(sessionId) || !this.d.meta.unreadIds().has(sessionId)) return
    this.d.meta.addRecap(sessionId, text.slice(0, 1000))
    this.d.analytics.event('chat.recap', { actor: 'system', sessionId, data: { chars: text.length } })
    this.soonListChanged()
  }

  /** A chat's runner says this many of its turns have ended; any the hub missed, e.g. with the runner offline, mark it unread. */
  turnsEnded(sessionId: string, turns: number): void {
    const seen = this.turnsSeen.get(sessionId)
    this.turnsSeen.set(sessionId, turns)
    // Unknown since the hub started; fewer since the runner restarted. Either way there's nothing to compare.
    if (seen === undefined || turns <= seen) return
    this.d.attention.turnEnded(sessionId, false)
    if (this.d.meta.staleRecap(sessionId)) this.soonListChanged()
  }

  /** A runner's transcript lines, already checked to be for one of its own chats. */
  takeLines(batch: TranscriptLines) {
    // Chats sort by this, so one from the future would sit at the top of the sidebar for good.
    batch.mtime = Math.min(batch.mtime, Date.now())
    const result = this.d.db.transaction(() => this.d.transcripts.append(batch))
    if (result.bytes === batch.bytes && (batch.lines.length || batch.reset)) {
      this.transcriptChanged(batch.sessionId, !!batch.more, !batch.subpath && batch.fromLine === 0)
      if (!batch.subpath) this.sendLiveContext(batch)
    }
    return result
  }

  /** Context in a live chat's new lines that its process doesn't send, e.g. CLAUDE.md files loaded; history has it for everyone else. */
  private sendLiveContext(batch: TranscriptLines): void {
    if (!this.d.machines.live(batch.sessionId) || !this.d.viewers.of(batch.sessionId).length) return
    const lines = batch.lines.filter((l) => l.includes('"attachment"') || l.includes('"isMeta":true'))
    if (!lines.length) return
    const uuids = new Set(
      lines.flatMap((l) => {
        try {
          const uuid = (JSON.parse(l) as { uuid?: unknown }).uuid
          return typeof uuid === 'string' ? [uuid] : []
        } catch {
          return []
        }
      }),
    )
    for (const message of this.d.transcripts.liveContext(batch.sessionId, uuids)) this.d.viewers.publish({ type: 'message', sessionId: batch.sessionId, message })
  }

  /**
   * A chat's transcript grew on the hub. The list may have a new title or time.
   * Viewers of a chat with no live process are watching history arrive, e.g.
   * after its machine reconnects, so they get it again; a live chat's viewers
   * already have it from the process.
   */
  private transcriptChanged(sessionId: string, more: boolean, fresh: boolean): void {
    // Its first lines give a new chat its title, though.
    if (this.d.machines.live(sessionId)) return fresh ? this.soonListChanged() : this.liveListChanged()
    this.soonListChanged()
    // Mid-way through a long transcript: they get it all once the rest is here.
    if (more || !this.d.viewers.of(sessionId).length) return
    this.stale.add(sessionId)
    this.resendStale()
  }
}

/** Whether saving `b` over `a` would change nothing. Attachments are only compared when there are none, since images can be big. */
function sameDraft(a: Draft, b: Draft): boolean {
  const attachments = a.attachments === b.attachments || (!hasAttachments(a.attachments) && !hasAttachments(b.attachments))
  const uploads = a.uploads.length === b.uploads.length && a.uploads.every((u, i) => u.id === b.uploads[i].id)
  return a.text === b.text && attachments && uploads && sameStart(a.start, b.start)
}

const sameStart = (a?: StartAt, b?: StartAt) => a?.machine === b?.machine && a?.cwd === b?.cwd && !a?.worktree === !b?.worktree

/** What a chat that hasn't started is listed as: the start of what's typed in it, or else what's attached. */
function draftTitle(text: string, image: boolean, upload?: string): string {
  const line = text.split('\n').find((l) => l.trim())?.trim() ?? ''
  return line ? (line.length > 80 ? `${line.slice(0, 80)}…` : line) : image ? 'Image' : (upload ?? 'Pasted text')
}

const typed = (d: Draft) => !!d.text || hasAttachments(d.attachments) || d.uploads.length > 0

/** How a chat that hasn't started is listed with this draft: empty when it isn't, with nothing typed or attached, or nowhere to run. */
const listing = (d: Draft) => (typed(d) && d.start ? JSON.stringify([draftTitle(d.text, d.attachments.images.length > 0, d.uploads[0]?.name), d.start]) : '')

/** What a child chat is listed as under its parent, from what it's for, e.g. Merge. */
const childTitle = (kind: string) => (kind ? kind[0].toUpperCase() + kind.slice(1) : 'Chat')

/** How much of what a chat was asked a review chat is told: each message, and all of them. */
const ASKED_EACH = 1500
const ASKED_ALL = 8000

/** What the user typed in a chat, in order, cut down to fit: the first message and the latest are kept over the ones between. */
function askedIn(messages: WireMessage[]): string[] {
  const asked = messages.flatMap((m) => {
    if (m.type !== 'user' || m.isMeta || m.isSynthetic || m.isCompactSummary || m.parent_tool_use_id) return []
    const content = (m.message as { content?: unknown } | undefined)?.content
    const blocks = typeof content === 'string' ? [content] : Array.isArray(content) ? content.flatMap((b) => (b?.type === 'text' ? [String(b.text ?? '')] : [])) : []
    // Harness-added text (reminders, command output) is wrapped in tags.
    const text = blocks
      .filter((b) => !b.trimStart().startsWith('<') || b.trimStart().startsWith('<comments>'))
      .map((b) => splitComments(splitUploads(b).text).text)
      .join('\n')
      .trim()
    return text ? [text.length > ASKED_EACH ? `${text.slice(0, ASKED_EACH)}…` : text] : []
  })
  while (asked.length > 2 && asked.reduce((n, a) => n + a.length, 0) > ASKED_ALL) asked.splice(1, 1)
  return asked
}
