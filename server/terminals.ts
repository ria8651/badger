import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, openSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { connect, type Socket } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { TerminalInfo } from '../shared/protocol.ts'
import { message } from './errors.ts'
import { Peer, ndjsonLink, type Remote } from './peer.ts'
import { listeningPorts } from './ports.ts'
import { signal } from './proc.ts'
import { PTY_HOST_VERSION, PTY_WIRE, type CreateSpec, type HostCommand, type HostEvent, type PtyHostApi } from './ptyProtocol.ts'

const HOST_SCRIPT = fileURLToPath(new URL('./ptyHost.ts', import.meta.url))

/**
 * macOS, on the Node bundled in Badger.app: start the host with launchd (see spawnLaunchd). On another Node, as with
 * `pnpm dev`, launchd would make that Node responsible for it, which isn't in Developer Tools as the terminal app
 * running it may be, and Linux and Windows don't check new binaries this way.
 */
const launchdHost = () => process.platform === 'darwin' && process.execPath.includes('.app/Contents/')

/** The pid of a launchd job's running process, if it's loaded and running. */
function launchdPid(service: string): number | undefined {
  try {
    const print = execFileSync('launchctl', ['print', service], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    return Number(/^\s*pid = (\d+)/m.exec(print)?.[1]) || undefined
  } catch {
    return undefined
  }
}

const xmlEscape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

type PlistValue = string | boolean | PlistValue[] | { [key: string]: PlistValue }

function plistValue(v: PlistValue): string {
  if (typeof v === 'boolean') return v ? '<true/>' : '<false/>'
  if (typeof v === 'string') return `<string>${xmlEscape(v)}</string>`
  if (Array.isArray(v)) return `<array>${v.map(plistValue).join('')}</array>`
  return `<dict>${Object.entries(v)
    .map(([k, x]) => `<key>${xmlEscape(k)}</key>${plistValue(x)}`)
    .join('')}</dict>`
}

const plistXml = (v: PlistValue) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">${plistValue(v)}</plist>\n`

export type TerminalEvent = { type: 'terminals'; terminals: TerminalInfo[] } | { type: 'output'; id: string; data: string }

/** How often running terminals are checked for ports they listen on. */
const PORTS_POLL_MS = 2000
/** The longest a request to the host is waited on. A host on older code never answers one it doesn't know. */
const CALL_TIMEOUT_MS = 60 * 1000
/** How long a host being restarted gets to exit before it's killed, and then to go once killed. */
const HOST_EXIT_MS = 5000
/** How long closing every terminal gets before the host is taken to be stuck: past ptyHost's kill grace and exit wait. */
const REMOVE_ALL_MS = 8000

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * The server's connection to the PTY host (server/ptyHost.ts), starting the
 * host when there isn't one. Terminals live in the host, so restarting the
 * server leaves them running; on reconnect the host sends them back.
 */
export class Terminals {
  private list: TerminalInfo[] = []
  private greeted = false
  private host: Peer<PtyHostApi> | null = null
  private ready: Promise<Peer<PtyHostApi>> | null = null
  private listeners = new Set<(e: TerminalEvent) => void>()
  /** The host runs older code than this server, so may not know every request. */
  private outdated = false
  /** The host speaks another PTY_HOST_VERSION than this server: started by older code, or by newer code since rolled back. */
  private mismatched = false
  /** From its hello, or from starting it: a host that never says hello can still be killed. */
  private hostPid: number | undefined
  /** Set while restartHost runs. */
  private restarting: Promise<void> | undefined
  /** Set while an outdated host with no terminals is shutting down so a current one can replace it. */
  private replacing = false
  private readonly socketPath: string
  /** What each running terminal listens on; the host doesn't know, so it's added to its list here. */
  private ports = new Map<string, number[]>()

  constructor(
    private dataDir: string,
    /** Environment for the host and so every terminal: the user's shell, minus what pnpm and Badger add. */
    private env: NodeJS.ProcessEnv,
  ) {
    this.socketPath = join(dataDir, 'pty.sock')
    setInterval(() => void this.pollPorts(), PORTS_POLL_MS).unref()
  }

  /** Every terminal, as the host last said, with the ports each listens on. */
  get terminals(): TerminalInfo[] {
    return this.list
  }

  /** False until the first host says hello. Before then the list is unknown, not empty. */
  get known(): boolean {
    return this.greeted
  }

  /** The host's protocol isn't this server's, so it behaves as other code did until it's restarted. */
  get stale(): boolean {
    return this.mismatched
  }

  /** Listeners run synchronously, in the order the host sent things. */
  on(listener: (e: TerminalEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  get(id: string): TerminalInfo | undefined {
    return this.list.find((t) => t.id === id)
  }

  /** Resolves once a host has said hello, starting one if there isn't one. */
  connect(): Promise<Peer<PtyHostApi>> {
    this.ready ??= this.open().catch((err) => {
      this.ready = null
      throw err
    })
    return this.ready
  }

  // The host's list broadcasts are throttled; take what a reply says straight away so callers can rely on get().
  async create(spec: CreateSpec): Promise<TerminalInfo> {
    if (this.restarting) throw new Error('Terminals are restarting; try again in a moment')
    return this.upsert(await (await this.call()).create(spec))
  }

  async stop(id: string): Promise<TerminalInfo> {
    return this.upsert(await (await this.call()).stop(id))
  }

  async restart(id: string): Promise<TerminalInfo> {
    return this.upsert(await (await this.call()).restart(id))
  }

  /**
   * Closes every terminal and starts a new host in place of this one: to put
   * it on this server's code, or when it's stuck. One that won't go is killed.
   */
  restartHost(): Promise<void> {
    // A second restart while one runs joins it.
    return (this.restarting ??= this.replaceHost().finally(() => (this.restarting = undefined)))
  }

  private async replaceHost(): Promise<void> {
    // One that never says hello is still connected to, and replaced.
    await Promise.race([this.connect().catch(() => {}), sleep(HOST_EXIT_MS)])
    const host = this.host
    const pid = this.hostPid
    const gone = () => !host || this.host !== host
    let asked = false
    if (host) {
      // Removing kills each terminal's whole tree, which shutting down alone doesn't; a stuck host isn't waited on for long.
      const removed = Promise.all(this.list.map((t) => this.remove(t.id))).then(
        () => true,
        (err) => (console.error('Closing terminals to restart the PTY host failed:', message(err)), false),
      )
      if (await Promise.race([removed, sleep(REMOVE_ALL_MS).then(() => false)])) {
        // The host's own throttled broadcast of the empty list may not get out before it exits.
        this.setList([])
        host.emit({ type: 'shutdown' } satisfies HostCommand)
        asked = true
      }
    }
    // A host that's stuck ignores shutdown, or wasn't asked.
    if (!(asked && (await this.until(gone))) && !gone() && pid) signal(pid, 'SIGTERM')
    if (!(await this.until(gone)) && pid) signal(pid, 'SIGKILL')
    if (!(await this.until(gone))) throw new Error('The PTY host wouldn’t exit')
    // It removes its socket as it exits; a killed one leaves it for the next host to clear. Something connecting meanwhile starts that host itself.
    await this.until(() => !existsSync(this.socketPath) || this.ready !== null)
    await this.connect()
  }

  private async until(done: () => boolean): Promise<boolean> {
    for (const deadline = Date.now() + HOST_EXIT_MS; !done() && Date.now() < deadline; ) await sleep(50)
    return done()
  }

  async rename(id: string, name?: string): Promise<TerminalInfo> {
    const host = await this.call()
    // An older host never answers a request it doesn't know.
    if (this.outdated) throw new Error('Terminals here run on older code that can’t rename them. Close them all to update it.')
    return this.upsert(await host.rename(id, name))
  }

  async remove(id: string): Promise<void> {
    await (await this.call()).remove(id)
    this.list = this.list.filter((t) => t.id !== id)
  }

  /** Plain text of the last `lines` lines on screen. */
  async text(id: string, lines: number): Promise<string> {
    return (await this.call()).text(id, lines)
  }

  /**
   * The screen as escape sequences. The callback runs synchronously in stream
   * order: output emitted before it is already in the snapshot, output after
   * it is not.
   */
  snapshot(id: string, done: (data: string | undefined) => void): void {
    if (!this.host) return void this.connect().then(() => (this.host ? this.snapshot(id, done) : done(undefined)), () => done(undefined))
    this.host.request('snapshot', [id], (err, data) => done(err ? undefined : data))
  }

  input(id: string, data: string): void {
    this.command({ type: 'input', id, data })
  }

  resize(id: string, cols: number, rows: number): void {
    this.command({ type: 'resize', id, cols, rows })
  }

  /** The host, once it has said hello. A call made after it drops fails at once rather than waiting. */
  private async call(): Promise<Remote<PtyHostApi>> {
    return (await this.connect()).remote
  }

  private command(command: HostCommand): void {
    this.host?.emit(command)
  }

  private upsert(info: TerminalInfo): TerminalInfo {
    info = this.withPorts(info)
    const i = this.list.findIndex((t) => t.id === info.id)
    this.list = i < 0 ? [...this.list, info] : this.list.with(i, info)
    return info
  }

  private withPorts = (t: TerminalInfo): TerminalInfo => {
    const ports = t.running ? this.ports.get(t.id) : undefined
    return ports ? { ...t, ports } : { ...t, ports: undefined }
  }

  private polling = false
  private async pollPorts(): Promise<void> {
    const running = this.list.filter((t) => t.running && t.pid)
    if (this.polling || (!running.length && !this.ports.size)) return
    this.polling = true
    try {
      const byPid = await listeningPorts(running.map((t) => t.pid!))
      const next = new Map<string, number[]>()
      for (const t of running) if (byPid.has(t.pid!)) next.set(t.id, byPid.get(t.pid!)!)
      const key = (m: Map<string, number[]>) => JSON.stringify([...m].sort())
      if (key(next) === key(this.ports)) return
      this.ports = next
      this.setList(this.list)
    } catch (err) {
      console.error('Checking terminal ports failed:', message(err))
    } finally {
      this.polling = false
    }
  }

  private setList(terminals: TerminalInfo[]): void {
    this.list = terminals.map(this.withPorts)
    this.emit({ type: 'terminals', terminals: this.list })
  }

  private emit(event: TerminalEvent): void {
    for (const l of this.listeners) l(event)
  }

  /** Connect to a running host, or start one and wait for it to listen. */
  private async open(): Promise<Peer<PtyHostApi>> {
    let socket = await this.dial().catch(() => null)
    if (!socket) {
      this.spawnHost()
      for (let i = 0; !socket && i < 50; i++) {
        await new Promise((r) => setTimeout(r, 100))
        socket = await this.dial().catch(() => null)
      }
      if (!socket) throw new Error(`PTY host did not start; see ${join(this.dataDir, 'pty-host.log')}`)
    }
    try {
      return await this.attach(socket)
    } catch (err) {
      if (!this.replacing) throw err
      // The outdated host removes its socket as it exits; then start a current one.
      this.replacing = false
      for (let i = 0; existsSync(this.socketPath) && i < 20; i++) await new Promise((r) => setTimeout(r, 100))
      return this.open()
    }
  }

  private dial(): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const s = connect(this.socketPath)
      s.once('connect', () => resolve(s))
      s.once('error', reject)
    })
  }

  private spawnHost(): void {
    if (launchdHost() && this.spawnLaunchd()) return
    const log = openSync(join(this.dataDir, 'pty-host.log'), 'a')
    // Detached into its own session so it survives this server, and Ctrl-C in the terminal that ran it.
    const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), HOST_SCRIPT, this.socketPath], {
      detached: true,
      stdio: ['ignore', log, log],
      env: this.env,
      cwd: homedir(),
    })
    this.hostPid = child.pid
    child.unref()
    closeSync(log)
  }

  /**
   * Starts the host as a launchd job of its own, so macOS holds Badger.app, whose Node runs it, responsible for it,
   * rather than the Badger that started it. A detached child stops counting as Badger.app once that Badger quits, and
   * then every new binary a terminal runs gets checked by Gatekeeper, slowing builds and tests, even with Badger in
   * Developer Tools. False when launchd won't take it, e.g. with no one logged in at the screen.
   */
  private spawnLaunchd(): boolean {
    const label = `com.ria8651.badger.pty-host.${createHash('sha256').update(this.dataDir).digest('hex').slice(0, 12)}`
    const service = `gui/${process.getuid!()}/${label}`
    // A job whose host still runs (its socket deleted, or this server out of files) is left alone, terminals and all.
    if (launchdPid(service)) {
      console.error(`The PTY host's launchd job ${label} is running but not answering on ${this.socketPath}`)
      return true
    }
    // One left by a host that exited is removed, to start afresh.
    try {
      execFileSync('launchctl', ['bootout', service], { stdio: 'ignore' })
    } catch {}
    // The environment goes in a file only this user can read, which the host deletes once read, not in the plist.
    const envFile = join(this.dataDir, `pty-host-env-${randomUUID()}.json`)
    writeFileSync(envFile, JSON.stringify(this.env), { mode: 0o600, flag: 'wx' })
    const log = join(this.dataDir, 'pty-host.log')
    const plist = join(this.dataDir, 'pty-host.plist')
    writeFileSync(
      plist,
      plistXml({
        Label: label,
        ProgramArguments: [process.execPath, '--import', import.meta.resolve('tsx'), HOST_SCRIPT, this.socketPath, envFile],
        WorkingDirectory: homedir(),
        StandardOutPath: log,
        StandardErrorPath: log,
        RunAtLoad: true,
        KeepAlive: false,
        // Terminals run builds: not throttled as a background job's would be.
        ProcessType: 'Interactive',
        // Each terminal is in a session of its own, but don't let launchd take them with the host regardless.
        AbandonProcessGroup: true,
      }),
    )
    let failed: unknown
    // Bootout can return before the job is gone, and bootstrap fails until it is.
    for (let i = 0; i < 3; i++) {
      try {
        execFileSync('launchctl', ['bootstrap', `gui/${process.getuid!()}`, plist], { stdio: 'pipe' })
        failed = undefined
        break
      } catch (err) {
        failed = err
        execFileSync('sleep', ['0.2'])
      }
    }
    if (failed) {
      rmSync(envFile, { force: true })
      console.error('Starting the PTY host with launchd failed, so it’s started directly:', message(failed))
      return false
    }
    // Until it says hello, so one that never does can still be killed.
    this.hostPid = undefined
    for (let i = 0; !this.hostPid && i < 10; i++) {
      this.hostPid = launchdPid(service)
      if (!this.hostPid) execFileSync('sleep', ['0.05'])
    }
    return true
  }

  /** Resolves once the host has said hello, so the terminal list is filled in. */
  private attach(socket: Socket): Promise<Peer<PtyHostApi>> {
    return new Promise((resolve, reject) => {
      const host: Peer<PtyHostApi> = new Peer<PtyHostApi>(
        ndjsonLink(socket, PTY_WIRE),
        {},
        [],
        (event: HostEvent) => {
          if (event.type !== 'hello') return this.handle(event)
          this.outdated = event.version < PTY_HOST_VERSION
          this.mismatched = event.version !== PTY_HOST_VERSION
          this.hostPid = event.pid
          if (event.version !== PTY_HOST_VERSION) {
            if (event.terminals.length === 0) {
              this.replacing = true
              host.emit({ type: 'shutdown' } satisfies HostCommand)
              return
            }
            console.warn(
              `PTY host ${event.pid} runs protocol v${event.version}, this server v${PTY_HOST_VERSION}. Close all terminals (or kill ${event.pid}) to update it.`,
            )
          }
          this.greeted = true
          this.setList(event.terminals)
          resolve(host)
        },
        () => {
          reject(new Error('PTY host closed the connection'))
          if (this.host !== host) return
          this.host = null
          this.ready = null
          // open() or restartHost() is already replacing it.
          if (this.replacing || this.restarting) return
          // The host died (it never exits while we're connected); start another so terminals can be opened again.
          // The list stays as it was until the new host says hello, rather than telling every browser there are none.
          setTimeout(() => this.connect().catch((err) => console.error(err.message)), 1000)
        },
        { timeoutMs: CALL_TIMEOUT_MS },
      )
      this.host = host
    })
  }

  private handle(event: Exclude<HostEvent, { type: 'hello' }>): void {
    if (event.type === 'terminals') this.setList(event.terminals)
    else if (event.type === 'output') this.emit(event)
  }
}
