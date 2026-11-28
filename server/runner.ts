import { mkdir, readFile, stat } from 'node:fs/promises'
import { homedir, hostname } from 'node:os'
import { extname, isAbsolute, join } from 'node:path'
import { renameSession } from '@anthropic-ai/claude-agent-sdk'
import { within } from '../shared/folders.ts'
import { WRAP_UP_TOOL_NAME } from '../shared/wrapUp.ts'
import { IMAGE_EXTENSIONS, IMAGE_TYPES, type ChatCommand, type ChatCommandReply, type ImageAttachment, type MovedFolder, type ReviewScope } from '../shared/protocol.ts'
import { BOARD_INSTRUCTIONS, BOARD_SERVER, boardOps } from './boardTools.ts'
import { Children } from './children.ts'
import { listModels } from './claudeProbe.ts'
import { checkoutFiles, findFiles, listCommands } from './completions.ts'
import { BadRequest, absolutePath, badRequest } from './errors.ts'
import { folderSize, forgetSize, listDir, listFolders } from './folders.ts'
import { MERGE_TOOL, mergeTool } from './merge.ts'
import { checkMove, moveChat, moveFolder } from './moveFolder.ts'
import { OpError, forwarded, mcpServer, toolName, type Op } from './ops.ts'
import { Later, Peer, remote, type Link, type Remote } from './peer.ts'
import { bridgeOps, openPreviewOp, previewInstructions } from './previewTools.ts'
import type { CreateSpec } from './ptyProtocol.ts'
import { changesStamp, reviewDiff } from './reviewDiff.ts'
import { REVIEW_DIFF_TOOL, REVIEW_DONE_TOOL, REVIEW_GROUP_TOOL, reviewGuideTools } from './reviewGuide.ts'
import {
  RUNNER_METHODS,
  RUNNER_PROTOCOL,
  type FileData,
  type HubApi,
  type HubEvent,
  type ImportedFile,
  type LiveInfo,
  type LiveSnapshot,
  type OpenOptions,
  type RunnerApi,
  type RunnerEvent,
  type RunnerWelcome,
} from './runnerProtocol.ts'
import { scriptOp } from './scripts.ts'
import { SessionManager } from './session.ts'
import { TranscriptSync, projectsDir, writeTranscript } from './sync.ts'
import { TERMINAL_INSTRUCTIONS, TERMINAL_SERVER, terminalOps } from './terminalTools.ts'
import { Terminals } from './terminals.ts'
import { writeUpload } from './uploads.ts'
import { WRAP_UP_INSTRUCTIONS, wrapUpTool } from './wrapUp.ts'
import { ContextReader, readAccount } from './usage.ts'
import { baseChoices, setBase } from './base.ts'
import { branchChoices, excludeWorktrees, gitPull, gitPush, gitStatus, gitSwitch, hasChanges, inaccessible, removeWorktree, rootOf, worktreeStatus } from './workspace.ts'

// Merging only starts a chat in the main checkout, and that chat asks for anything risky itself.
const MERGE_TOOL_NAME = `mcp__${BOARD_SERVER}__${MERGE_TOOL}`
// A review chat's own: reading the diff, and showing its guide.
const REVIEW_GUIDE_TOOL_NAMES = [REVIEW_DIFF_TOOL, REVIEW_GROUP_TOOL, REVIEW_DONE_TOOL].map((t) => `mcp__${BOARD_SERVER}__${t}`)
/** The biggest file the browser can fetch from a runner, e.g. an image to attach. */
const MAX_FILE_BYTES = 20 * 1024 * 1024

export interface RunnerOptions {
  /** Where new chats start by default. */
  /** Where folderless chats run. */
  scratchDir: string
  /** Where files attached to messages go, for Claude to read. */
  uploadsDir: string
  /** For the PTY host's socket and log. */
  dataDir: string
  /** Environment for terminals: the user's shell, minus what pnpm and Badger add. */
  env: NodeJS.ProcessEnv
}

/**
 * Everything that has to happen on the machine with the files: Claude Code
 * processes, their tools, terminals, git. It serves the hub over a link,
 * which drops and comes back for a remote runner; Claude keeps working
 * meanwhile, and the transcripts catch up when the hub is back.
 */
export class Runner implements RunnerApi {
  readonly manager: SessionManager
  readonly terminals: Terminals
  private peer: Peer<HubApi> | null = null
  private machine = ''
  /** The hub's own machine: the hub's proxy reaches its ports, so Claude can drive its previews. */
  private local = false
  /** The chats the hub has put on this machine. Only these are copied to it. */
  private chats = new Set<string>()
  /** The review chats among them, as the hub said when it sent them a message. */
  private reviews = new Set<string>()
  private children: Children
  private sync: TranscriptSync
  private contexts: ContextReader
  /** Per chat, its turns that have ended, as LiveInfo.turns. Kept after it closes, so a chat that starts again counts on. */
  private turns = new Map<string, number>()
  /** The hub, as whichever link is up now; calls fail while none is. */
  private readonly hub: Remote<HubApi>
  private opList?: Op[]

  constructor(private opts: RunnerOptions) {
    this.hub = remote<HubApi>((method, args) => (this.peer ? this.peer.call(method, args) : Promise.reject(new Error('Not connected to the Badger hub'))))
    this.terminals = new Terminals(opts.dataDir, opts.env)
    this.manager = new SessionManager(
      () => this.sendLive(),
      (sessionId, cwd) => {
        const ops = this.ops()
        const ctx = { sessionId, cwd }
        return {
          mcpServers: {
            [BOARD_SERVER]: mcpServer(BOARD_SERVER, `${BOARD_INSTRUCTIONS}\n${WRAP_UP_INSTRUCTIONS}`, ops, ctx, [
              // Only as tools: each shows inside its own call.
              mergeTool(
                {
                  machine: () => this.machine,
                  cardOf: (id) => this.hub.chatCard(id),
                  finish: async (id, card) => {
                    await (card ? this.hubOp(id, 'cards.update', { id: card.id, status: 'done' }) : this.hubOp(id, 'chats.archive', {}))
                  },
                  manager: this.manager,
                  terminals: this.terminals,
                  children: this.children,
                },
                sessionId,
                cwd,
                MERGE_TOOL_NAME,
              ),
              wrapUpTool(),
              ...(this.reviews.has(sessionId) ? reviewGuideTools(sessionId, cwd, join(this.opts.dataDir, 'review-guides')) : []),
            ]),
            [TERMINAL_SERVER]: mcpServer(TERMINAL_SERVER, [...TERMINAL_INSTRUCTIONS, ...previewInstructions(this.local)].join('\n'), ops, ctx),
          },
          allowedTools: [...ops.filter((o) => o.autoAllow).map(toolName), MERGE_TOOL_NAME, WRAP_UP_TOOL_NAME, ...REVIEW_GUIDE_TOOL_NAMES],
          readable: [this.opts.uploadsDir],
          turnContext: () => this.hub.cardContext(sessionId),
          contextAdded: (text) => void this.hub.contextSeen(sessionId, text).catch(() => {}),
        }
      },
      (sessionId) => {
        const queued = !!this.manager.get(sessionId)?.hasQueued
        const turns = (this.turns.get(sessionId) ?? 0) + (queued ? 0 : 1)
        this.turns.set(sessionId, turns)
        this.emit({ type: 'turn_end', sessionId, queued, turns })
        this.sync.touch(sessionId)
      },
      (session) =>
        session.subscribe((event) => {
          // The hub works out who's waiting from the live list, so it has to be current before the prompt arrives.
          if (event.type === 'permission_request' || event.type === 'permission_resolved') this.sendLive()
          this.emit({ type: 'session', event })
          if (event.type === 'message' && event.message.type !== 'stream_event') this.sync.touch(session.id)
        }),
    )
    this.children = new Children(this.manager, async (child) => {
      const id = await this.hub.startChild(child)
      this.chats.add(id)
      return id
    })
    this.contexts = new ContextReader(this.manager)
    this.sync = new TranscriptSync(
      this.hub,
      () => this.manager.all().map((s) => s.id),
      () => this.chats,
    )
    this.terminals.on((e) => {
      if (e.type === 'terminals') this.emit({ type: 'terminals', terminals: e.terminals, stale: this.terminals.stale })
      else this.emit({ type: 'term_output', id: e.id, data: e.data })
    })
  }

  /** Serves the hub over this link until it closes. Resolves once the hub has said who this machine is and which chats are on it. */
  async connect(link: Link): Promise<RunnerWelcome> {
    const peer = new Peer<HubApi>(
      link,
      this,
      RUNNER_METHODS,
      (event: HubEvent) => {
        if (event.type === 'term_input') this.terminals.input(event.id, event.data)
        else if (event.type === 'term_resize') this.terminals.resize(event.id, event.cols, event.rows)
      },
      () => {
        if (this.peer !== peer) return
        this.peer = null
        this.sync.stop()
      },
    )
    this.peer = peer
    const me = await peer.remote.hello({
      protocol: RUNNER_PROTOCOL,
      hostname: hostname(),
      platform: process.platform,
      workspaceDir: homedir(),
      scratchDir: this.opts.scratchDir,
    })
    this.machine = me.id
    if (me.local !== this.local) this.opList = undefined
    this.local = me.local
    // Added to, not replaced: a chat the hub sent here while hello's answer was on its way is already in it. Chats never move off.
    for (const id of me.chats) this.chats.add(id)
    this.sendLive()
    // Before the PTY host has said hello the list is unknown, not empty; it's sent once it arrives.
    if (this.terminals.known) this.emit({ type: 'terminals', terminals: this.terminals.terminals, stale: this.terminals.stale })
    this.terminals.connect().catch((err) => console.error(err.message))
    this.sync.start()
    return me
  }

  closeAll(): void {
    this.manager.closeAll()
  }

  /**
   * Every op a chat here has. The board's run on the hub, which has it, and so
   * do the preview bridge's, for the hub's own machine only: its proxy is
   * what puts the bridge in the page. The rest run here.
   */
  private ops(): Op[] {
    if (this.opList) return this.opList
    const onHub = (o: Op, args: unknown, ctx: { sessionId: string }) => this.hub.runOp(ctx.sessionId, o.script, args).catch(asOpError)
    const ops: Op[] = [
      ...forwarded(boardOps, onHub),
      ...(this.local ? forwarded(bridgeOps, onHub) : []),
      ...terminalOps(this.terminals),
      openPreviewOp({ open: (sessionId, preview) => this.hub.openPreview(sessionId, preview) }),
    ]
    ops.push(scriptOp(BOARD_SERVER, () => ops))
    return (this.opList = ops)
  }

  /** One of the hub's ops, as a chat here; its value. */
  private async hubOp(sessionId: string, script: string, input: unknown): Promise<unknown> {
    return (await this.hub.runOp(sessionId, script, input).catch(asOpError)).value
  }

  private emit(event: RunnerEvent): void {
    this.peer?.emit(event)
  }

  private sendLive(): void {
    const sessions: LiveInfo[] = this.manager.all().map((s) => ({
      id: s.id,
      cwd: s.cwd,
      running: this.manager.isRunning(s.id),
      since: s.workingSince,
      waiting: s.waiting,
      turns: this.turns.get(s.id) ?? 0,
      agents: s.runningAgents(),
    }))
    this.emit({ type: 'live', sessions })
  }

  // ── What the hub asks of it ──

  async send(sessionId: string, opts: OpenOptions, text: string, pastes: string[], images: ImageAttachment[]): Promise<void> {
    // The hub only sends chats it has put on this machine.
    this.chats.add(sessionId)
    if (opts.review) this.reviews.add(sessionId)
    const isNew = !this.manager.get(sessionId)
    if (isNew && opts.worktree !== undefined && opts.cwd) {
      await excludeWorktrees(opts.cwd).catch(() => {
        throw new BadRequest(`${opts.cwd} isn't a git repository, so it can't have worktrees`)
      })
    }
    const session = await this.manager.open(sessionId, opts).catch(badRequest)
    if (!session.send(text, pastes, images)) throw new Error('Session is closed; try again')
  }

  writeUpload(name: string, path: string | null, data: string): Promise<string> {
    return writeUpload(this.opts.uploadsDir, name, path, Buffer.from(data, 'base64')).catch(badRequest)
  }

  async command(sessionId: string, command: ChatCommand): Promise<ChatCommandReply> {
    const session = this.manager.get(sessionId)
    if (session) return session.command(command)
    // With no live process there's nothing to stop or answer, and no draft pending.
    if (command.type === 'answer_draft' || command.type === 'plan_draft') return false
  }

  liveSnapshot(sessionId: string, known: string[]): Later<LiveSnapshot | null> {
    return new Later((settle) => settle(null, this.manager.get(sessionId)?.snapshot(new Set(known)) ?? null))
  }

  contextUsage(sessionId: string) {
    return this.contexts.context(sessionId)
  }

  async recap(sessionId: string) {
    return this.manager.get(sessionId)?.recap()
  }

  accountUsage() {
    return readAccount(this.manager)
  }

  models() {
    return listModels()
  }

  async rename(sessionId: string, title: string): Promise<void> {
    await renameSession(sessionId, title).catch(badRequest)
    this.sync.touch(sessionId)
  }

  async importTranscript(sessionId: string, cwd: string, file: ImportedFile): Promise<void> {
    if (!isAbsolute(cwd) || inaccessible(cwd)) throw new BadRequest(`${cwd} doesn't exist or can't be opened`)
    if (file.subpath && file.subpath.split('/').some((p) => !p || p === '.' || p === '..')) throw new BadRequest(`Bad transcript file ${file.subpath}`)
    this.chats.add(sessionId)
    await writeTranscript(sessionId, cwd, file).catch(badRequest)
    this.sync.touch(sessionId)
  }

  inaccessible(dirs: string[]): string[] {
    return dirs.filter(inaccessible)
  }

  workspaceRoot(cwd: string): Promise<string> {
    return rootOf(cwd)
  }

  commands(cwd: string) {
    return listCommands(absolutePath(cwd)).catch(badRequest)
  }

  findFiles(cwd: string, typed: string) {
    return findFiles(absolutePath(cwd), typed).catch(badRequest)
  }

  checkoutFiles(cwd: string) {
    return checkoutFiles(absolutePath(cwd)).catch(badRequest)
  }

  worktreeStatus(path: string) {
    return worktreeStatus(path).catch(badRequest)
  }

  gitStatus(path: string, fetch: boolean) {
    return gitStatus(path, fetch).catch(badRequest)
  }

  gitPush(path: string) {
    return gitPush(path).catch(badRequest)
  }

  baseChoices(path: string) {
    return baseChoices(path).catch(badRequest)
  }

  setBase(path: string, base: string | null) {
    return setBase(path, base).catch(badRequest)
  }

  reviewDiff(path: string, scope: ReviewScope, context: number, only?: string) {
    return reviewDiff(path, scope, context, only).catch(badRequest)
  }

  changesStamp(path: string) {
    return changesStamp(path).catch(badRequest)
  }

  /** Fine while a chat is working: a fast-forward won't touch files with uncommitted changes, and Claude rereads a file that changed under it. */
  async gitPull(path: string) {
    await gitPull(path).catch(badRequest)
  }

  branchChoices(path: string) {
    return branchChoices(path).catch(badRequest)
  }

  /** Fine while a chat is working, as pulling is: git won't switch over uncommitted changes it would lose. */
  async gitSwitch(path: string, to: string, create: boolean) {
    await gitSwitch(path, to, create).catch(badRequest)
  }

  async removeWorktree(dir: string): Promise<void> {
    if (this.manager.busyIn(dir)) throw new BadRequest('A chat is still working in this worktree')
    // Asked before its terminals go, so one kept for its changes keeps them too.
    if (await hasChanges(dir).catch(badRequest)) throw new BadRequest('It has uncommitted changes. Commit or discard them first.')
    for (const t of this.terminals.terminals.filter((t) => t.root === dir)) await this.terminals.remove(t.id)
    for (const s of this.manager.in(dir)) s.close()
    await removeWorktree(dir).catch(badRequest)
    forgetSize(dir)
  }

  listFolders(used: [string, number][], added: [string, number][], hidden: string[]) {
    const all = new Map(used)
    // So a machine with no chats yet still offers somewhere to start.
    if (!all.has(homedir())) all.set(homedir(), 0)
    all.delete(this.opts.scratchDir)
    return listFolders(all, new Map(added), new Set(hidden))
  }

  folderSize(path: string) {
    return folderSize(absolutePath(path))
  }

  async moveFolder(fromPath: string, toPath: string, chats: string[]): Promise<MovedFolder> {
    const from = absolutePath(fromPath)
    const to = absolutePath(toPath)
    const inside = (path: string) => within(path, from)
    // What Badger itself runs from, and where it starts chats, would be gone from under it.
    if ([process.cwd(), homedir(), this.opts.scratchDir, this.opts.uploadsDir, this.opts.dataDir, projectsDir()].some(inside)) {
      throw new BadRequest(`Badger keeps its own things in ${from}, so it can't move it`)
    }
    try {
      checkMove(from, to)
    } catch (err) {
      badRequest(err)
    }
    const busy = () => {
      if (this.manager.all().some((s) => inside(s.cwd) && s.working)) throw new BadRequest('A chat is working in it. Wait for it to finish, or stop it, first.')
      if (this.terminals.terminals.some((t) => t.running && (inside(t.cwd) || inside(t.root)))) throw new BadRequest('A terminal is running in it. Stop it first.')
    }
    busy()
    // Idle ones start again from their transcripts, in the new place.
    await Promise.all(this.manager.all().flatMap((s) => (inside(s.cwd) ? [(s.close(), s.ended)] : [])))
    // Something may have started there meanwhile.
    busy()
    if (this.manager.all().some((s) => inside(s.cwd))) throw new BadRequest('A chat started in it just now. Try again once it has finished.')
    const { stamped, ...done } = await moveFolder(from, to, chats).catch(badRequest)
    // So the hub has where they are now before it answers, and shows them there.
    await this.sync.flush(...stamped)
    forgetSize(from)
    return done
  }

  async moveChat(ids: string[], toPath: string): Promise<void> {
    const to = absolutePath(toPath)
    if (ids.some((id) => this.manager.get(id)?.working)) throw new BadRequest('This chat, or one under it, is working. Wait for it to finish, or stop it, first.')
    // Idle, they start again from their transcripts, in the new place.
    const live = ids.flatMap((id) => this.manager.get(id) ?? [])
    for (const s of live) s.close()
    await Promise.all(live.map((s) => s.ended))
    if (ids.some((id) => this.manager.get(id))) throw new BadRequest('This chat started again just now. Try again once it has finished.')
    // One under it that never ran has no transcript to stamp; the chat itself must have one.
    for (const [i, id] of ids.entries()) if (!(await moveChat(id, to).catch(badRequest)) && i === 0) throw new BadRequest("This chat hasn't been saved yet, so it can't be moved")
    // So the hub has where they are now before it answers, and shows them there.
    await this.sync.flush(...ids)
  }

  listDir(path: string | undefined, hidden: boolean) {
    return listDir(path ? absolutePath(path) : this.home(), hidden).catch(badRequest)
  }

  async makeDir(path: string): Promise<string> {
    const dir = absolutePath(path)
    await mkdir(dir).catch(badRequest)
    return dir
  }

  async readFile(path: string): Promise<FileData> {
    const file = absolutePath(path)
    const info = await stat(file).catch(badRequest)
    if (info.isDirectory()) throw new BadRequest('path must be a file')
    if (info.size > MAX_FILE_BYTES) throw new BadRequest(`${file} is too big to open here`)
    const type = IMAGE_TYPES.find((t) => IMAGE_EXTENSIONS[t].includes(extname(file).toLowerCase()))
    return { type, data: (await readFile(file)).toString('base64') }
  }

  termCreate(spec: CreateSpec) {
    return this.terminals.create(spec).catch(badRequest)
  }

  termRestart(id: string) {
    return this.terminals.restart(id)
  }

  termRename(id: string, name?: string) {
    return this.terminals.rename(id, name).catch(badRequest)
  }

  termRemove(id: string) {
    return this.terminals.remove(id)
  }

  termSnapshot(id: string): Later<string | undefined> {
    return new Later((settle) => this.terminals.snapshot(id, (data) => settle(null, data)))
  }

  termRestartHost() {
    return this.terminals.restartHost()
  }

  /** Where the file browser starts: the user's home. */
  private home(): string {
    return homedir()
  }
}

/** A failure the hub says the caller should read, as an op's own. */
const asOpError = (err: unknown): never => {
  throw err instanceof BadRequest ? new OpError(err.message) : err
}
