import { mkdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { WebSocketServer } from 'ws'
import { LOCAL_MACHINE } from '../shared/protocol.ts'
import { Analytics } from './analytics.ts'
import { Attention } from './attention.ts'
import { BRIDGE_PATH, Bridges } from './bridge.ts'
import { boardOps } from './boardTools.ts'
import { Board } from './board.ts'
import { ChatMeta } from './chatMeta.ts'
import { Database } from './db.ts'
import { REPO, loadDotEnv, shellEnv } from './env.ts'
import { apiRoutes } from './hub/api.ts'
import { serveBrowser } from './hub/browsers.ts'
import { Chats } from './hub/chats.ts'
import { httpHandler, isLoopback, sameOrigin } from './hub/http.ts'
import { RunnerLink } from './hub/runnerLink.ts'
import { HubTerminals } from './hub/terminals.ts'
import { HubTracking } from './hub/tracking.ts'
import { HeldUploads } from './hub/uploads.ts'
import { Viewers, debounced } from './hub/viewers.ts'
import { Machines, mismatch } from './machines.ts'
import { memoryLinks, wsLink } from './peer.ts'
import { ChatPlacement } from './placement.ts'
import { proxyPreview, proxyPreviewUpgrade, previewPort } from './preview.ts'
import { QuickActions } from './quickActions.ts'
import { bridgeOps } from './previewTools.ts'
import { Runner } from './runner.ts'
import { PROTOCOL_HEADER, RUNNER_MAX_FRAME, RUNNER_PROTOCOL } from './runnerProtocol.ts'
import { SourceMaps } from './sourceMaps.ts'
import { Transcripts } from './transcripts.ts'
import { Updater } from './update.ts'
import { AccountLimits } from './usage.ts'
import { prepareScratch } from './workspace.ts'

// Terminals get the environment Badger was started with, before .env adds PORT and friends.
const startEnv = shellEnv(process.env)
loadDotEnv()

/** How often plan usage is read again while a tab is open or a chat is working, besides after each turn. */
const ACCOUNT_POLL_MS = 5 * 60 * 1000
/** Otherwise it's read this often anyway, so its history has no gaps. */
const ACCOUNT_IDLE_POLL_MS = 60 * 60 * 1000
/** How often counts kept for analytics, like terminal use, are written out. */
const ANALYTICS_FLUSH_MS = 60 * 1000
/** Changes to the chat list or runners within this long go out to tabs as one, however often runners send them. */
const LIST_DEBOUNCE_MS = 200
/** How often connected runners are pinged; one that hasn't answered the last ping by the next is dropped. */
const RUNNER_PING_MS = 30 * 1000

const PORT = Number(process.env.PORT ?? 3001)
const HOST = process.env.HOST ?? '127.0.0.1'
const DIST = join(REPO, 'dist')
const sourceMaps = new SourceMaps(DIST)
const DATA_DIR = resolve(REPO, process.env.DATA_DIR ?? 'data')
// Folderless chats run here. Outside DATA_DIR, which defaults to inside this repo.
const SCRATCH_DIR = resolve(process.env.SCRATCH_DIR || join(homedir(), '.badger', 'scratch'))
// Files attached to messages go here, for Claude to read.
const UPLOADS_DIR = resolve(process.env.UPLOADS_DIR || join(homedir(), '.badger', 'uploads'))
// Bound to loopback, requests are checked to be for a local name too (see sameOrigin).
const CHECK_HOST = isLoopback(HOST)

prepareScratch(SCRATCH_DIR)
mkdirSync(UPLOADS_DIR, { recursive: true })

// ── The hub's parts, and what each tells the browsers ──

const viewers = new Viewers()
/** Tells every tab to fetch the chat list again; each fetch asks every machine about its folders. */
// Archiving a chat changes what needs you too, as archived ones don't.
const listChanged = debounced(() => (viewers.toAll({ type: 'sessions_changed' }), attention.update()), LIST_DEBOUNCE_MS)
const machinesChanged = debounced(() => viewers.toAll({ type: 'machines', machines: machines.list() }), LIST_DEBOUNCE_MS)
const cardsChanged = () => viewers.toAll({ type: 'cards_changed' })

const db = new Database(DATA_DIR)
const meta = new ChatMeta(db, listChanged)
const board = new Board(db, meta)
const transcripts = new Transcripts(db.sql)
const placement = new ChatPlacement(db)
const quickActions = new QuickActions(db, (actions) => viewers.toAll({ type: 'quick_actions', actions }))
const analytics = new Analytics(db, board, placement)
const tracking = new HubTracking(analytics)
const bridges = new Bridges()
const bridge = bridgeOps(bridges)

const machines: Machines = new Machines(db.sql, placement, {
  onChange: (id, runner) => link.onChange(id, runner),
  onEvent: (machine, event) => link.onEvent(machine, event),
})
const attention = new Attention(
  meta,
  () => machines.allLive().flatMap((s) => (s.waiting ? [s.id] : [])),
  (e) => viewers.publish(e),
  (sessionId) => analytics.event('chat.unread', { actor: 'system', sessionId }),
)
/** The machine plan usage was last read from. */
let accountMachine: string | undefined
const account = new AccountLimits(
  () => {
    const runner = machines.any()
    accountMachine = runner?.id
    return runner?.remote.accountUsage()
  },
  (usage) => {
    analytics.usage(accountMachine, usage)
    viewers.toAll({ type: 'account_usage', usage })
  },
)
const updater = new Updater((update) => viewers.toAll({ type: 'update_ready', ...update }))
const terminals = new HubTerminals(machines, placement, viewers)
const uploads = new HeldUploads(join(DATA_DIR, 'uploads'), meta.draftUploads())
const chats = new Chats({ db, board, meta, transcripts, machines, placement, viewers, attention, analytics, uploads, scratchDir: SCRATCH_DIR, listChanged, cardsChanged })
const link: RunnerLink = new RunnerLink({
  db,
  board,
  meta,
  transcripts,
  machines,
  placement,
  chats,
  terminals,
  viewers,
  attention,
  account,
  analytics,
  tracking,
  ops: [...boardOps({ board, meta, onChange: cardsChanged, chats: (ids) => chats.info(ids) }), ...bridge],
  hubOnly: new Set(bridge.map((o) => o.script)),
  listChanged,
  machinesChanged,
})

// Limits move with use on other machines too, so read them now and then while anyone's looking or anything's working,
// and once in a while regardless, for their history.
setInterval(() => {
  const working = machines.allLive().some((s) => s.running)
  const stale = Date.now() - (account.latest()?.at ?? 0) >= ACCOUNT_IDLE_POLL_MS
  if (viewers.count || working || stale) void account.refresh()
}, ACCOUNT_POLL_MS).unref()
setInterval(() => analytics.flush(), ANALYTICS_FLUSH_MS).unref()

// ── HTTP and WebSockets ──

const PREVIEW_HOSTS = { ownPort: PORT, localOnly: CHECK_HOST }

const api = httpHandler(
  [
    ...apiRoutes({ board, transcripts, machines, quickActions, chats, cardsChanged, listChanged, config: { defaultCwd: homedir(), scratchCwd: SCRATCH_DIR, port: PORT, version: updater.version, updates: updater.enabled } }),
    ...chats.routes(),
    ...terminals.routes(),
    ...updater.routes(),
  ],
  {
    dist: DIST,
    checkHost: CHECK_HOST,
    onChange: ({ method, path, status, ms }) => analytics.event('api', { actor: { source: 'ui' }, durationMs: ms, data: { method, path, status } }),
  },
)

const server = createServer((req, res) => {
  const preview = previewPort(req.headers.host, PREVIEW_HOSTS)
  if (preview) return proxyPreview(req, res, preview)
  void api(req, res)
})

// Node gives up on a request that isn't all in after 5 minutes, which a big upload can take longer than.
server.requestTimeout = 0

const wss = new WebSocketServer({ noServer: true })
// Transcript lines can be big (pasted images); runners send bigger ones as blanks (see sync.ts).
const runnerWss = new WebSocketServer({ noServer: true, maxPayload: RUNNER_MAX_FRAME })

server.on('upgrade', (req, socket, head) => {
  const preview = previewPort(req.headers.host, PREVIEW_HOSTS)
  if (preview) {
    if (req.url === `${BRIDGE_PATH}bridge`) return bridges.upgrade(req, socket, head, preview)
    return proxyPreviewUpgrade(req, socket, head, preview)
  }
  const url = new URL(req.url ?? '/', 'http://x')
  const refuse = (status: string, why = '') => {
    socket.write(`HTTP/1.1 ${status}\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\n${why}`)
    socket.destroy()
  }
  if (url.pathname === '/runner') {
    // A runner: no browser session, so it's let through the proxy in front and has a token instead.
    const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')
    const machine = token ? machines.byToken(token) : undefined
    if (!machine) return refuse('401 Unauthorized', 'Unknown or revoked runner token')
    if (req.headers[PROTOCOL_HEADER] !== String(RUNNER_PROTOCOL)) {
      const why = mismatch(req.headers[PROTOCOL_HEADER])
      machines.refused(machine, why)
      return refuse('426 Upgrade Required', why)
    }
    // Dropped if it stops answering pings, e.g. a laptop that went to sleep mid-connection.
    return runnerWss.handleUpgrade(req, socket, head, (ws) => machines.attach(machine, wsLink(ws, { pingMs: RUNNER_PING_MS }), link.api, token))
  }
  if (url.pathname !== '/ws') return refuse('404 Not Found')
  if (!sameOrigin(req, CHECK_HOST)) return refuse('403 Forbidden')
  wss.handleUpgrade(req, socket, head, (ws) => serveBrowser(ws, { viewers, chats, terminals, machines, quickActions, attention, account, analytics, sourceMaps, updater }))
})

// ── The hub's own machine: a runner in this process, over an in-memory link ──

const runner = new Runner({ scratchDir: SCRATCH_DIR, uploadsDir: UPLOADS_DIR, dataDir: DATA_DIR, env: startEnv })
const [hubEnd, runnerEnd] = memoryLinks()
// Before the hub's runner connects, so its first chat list has them.
placement.importOlderChats(join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects'))
machines.attach(LOCAL_MACHINE, hubEnd, link.api)
runner.connect(runnerEnd).catch((err) => console.error('The hub’s own runner failed to start:', err))

server.listen(PORT, HOST, () => {
  analytics.event('hub.start', {
    actor: 'system',
    data: { version: analytics.version, node: process.version, platform: process.platform, arch: process.arch, runnerProtocol: RUNNER_PROTOCOL },
  })
  console.log(`badger server on http://${HOST}:${PORT}`)
  updater.start()
})

// A promise nobody caught, e.g. from a runner's odd answer, is a bug to fix, not a reason to drop every chat.
process.on('unhandledRejection', (err) => console.error('Unhandled rejection:', err))

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    analytics.flush()
    analytics.event('hub.stop', { actor: 'system', durationMs: Math.round(process.uptime() * 1000), data: { signal: sig } })
    runner.closeAll()
    process.exit(0)
  })
}
