// A test build of the desktop app, separate from the real one, and commands to drive it. It's built with the driver
// (app/src/driver.rs) under its own identity, com.ria8651.badger.test, so it has its own settings rather than
// Badger.app's, and it opens a Badger server run from this checkout as its hub. That server has its own data and
// scratch folders, but it's still you: it sees your Claude chats, folders and git repos, as any Badger here would.
//
//   node scripts/app-test.mjs start [--hub URL] [--no-build]
//       Builds the web app and the test app, starts this checkout's server (unless --hub names one) and the app, and
//       runs until stopped: Ctrl-C quits both. Run it in a terminal.
//   node scripts/app-test.mjs run 'document.title'
//       Runs JavaScript in the app's page, as an async function (an expression, or a body that returns), and prints
//       the result as JSON.
//   node scripts/app-test.mjs shot [file.png]
//       Saves a screenshot of the page (default /tmp/badger-app-test/shot.png) and prints where.
//   node scripts/app-test.mjs goto URL
//   node scripts/app-test.mjs front
//       Brings the window to the front. WebKit counts a covered window's page as hidden, and pages act on that.
//   node scripts/app-test.mjs status
//
// BADGER_TEST_PORT (default 3101) is the server's port, BADGER_DRIVER_PORT (default 3199) the driver's.

import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const IDENTIFIER = 'com.ria8651.badger.test'
const SERVER_PORT = Number(process.env.BADGER_TEST_PORT ?? 3101)
const DRIVER_PORT = Number(process.env.BADGER_DRIVER_PORT ?? 3199)
const DRIVER = `http://127.0.0.1:${DRIVER_PORT}`
const SCRATCH = '/tmp/badger-app-test'
const APP_DATA = join(homedir(), 'Library/Application Support', IDENTIFIER)
// Its own target folder, so a test build and a real one are never the same binary.
const TARGET = 'app/target/test'
const BINARY = join(TARGET, 'debug/badger-app')
// The driver only answers requests with this, so a web page can't drive the app. Kept for the other commands.
const TOKEN_FILE = join(SCRATCH, 'driver-token')

const [command, ...args] = process.argv.slice(2)
const option = (name) => {
  const i = args.indexOf(name)
  return i < 0 ? undefined : args[i + 1]
}
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

async function waitFor(what, test, seconds = 60) {
  for (let i = 0; i < seconds * 4; i++) {
    if (await test().catch(() => false)) return
    await sleep(250)
  }
  throw new Error(`${what} didn't come up in ${seconds}s`)
}

async function start() {
  const hub = option('--hub') ?? `http://localhost:${SERVER_PORT}/`
  if (!args.includes('--no-build')) {
    execFileSync('pnpm', ['build'], { stdio: 'inherit' })
    execFileSync('cargo', ['build', '--features', 'driver'], {
      cwd: 'app',
      stdio: 'inherit',
      env: { ...process.env, CARGO_TARGET_DIR: 'target/test', TAURI_CONFIG: JSON.stringify({ identifier: IDENTIFIER, productName: 'Badger Test' }) },
    })
  }
  const children = []
  const quit = () => {
    for (const child of children) child.kill('SIGTERM')
    process.exit(0)
  }
  process.on('SIGINT', quit)
  process.on('SIGTERM', quit)

  if (!option('--hub')) {
    mkdirSync(join(SCRATCH, 'data'), { recursive: true })
    const server = spawn('npx', ['tsx', 'server/index.ts'], {
      stdio: 'inherit',
      env: { ...process.env, PORT: String(SERVER_PORT), DATA_DIR: join(SCRATCH, 'data'), SCRATCH_DIR: join(SCRATCH, 'scratch'), NODE_ENV: 'production' },
    })
    children.push(server)
    server.on('exit', (code) => (console.log(`[app-test] server exited (${code})`), quit()))
    await waitFor('The server', async () => (await fetch(hub)).ok)
  }

  // The test app opens the hub, and only that: no runner, no server of its own.
  mkdirSync(APP_DATA, { recursive: true })
  const configFile = join(APP_DATA, 'app.json')
  const config = existsSync(configFile) ? JSON.parse(readFileSync(configFile, 'utf8')) : {}
  writeFileSync(configFile, JSON.stringify({ ...config, connection: 'hub', hub, runner: false }, null, 2) + '\n')

  if (!existsSync(BINARY)) throw new Error(`No test build at ${BINARY}; run start without --no-build`)
  const token = randomBytes(24).toString('hex')
  mkdirSync(SCRATCH, { recursive: true })
  writeFileSync(TOKEN_FILE, token, { mode: 0o600 })
  const app = spawn(BINARY, [], { stdio: 'inherit', env: { ...process.env, BADGER_DRIVER_PORT: String(DRIVER_PORT), BADGER_DRIVER_TOKEN: token } })
  children.push(app)
  app.on('error', (e) => (console.log(`[app-test] couldn't start the app: ${e.message}`), quit()))
  app.on('exit', (code) => (console.log(`[app-test] app exited (${code})`), quit()))
  await waitFor('The app', async () => (await driver('/status')).ok)
  console.log(`[app-test] Badger Test is up, showing ${hub}. Drive it with: node scripts/app-test.mjs run|shot|goto|status`)
}

async function driver(path, init = {}) {
  const token = existsSync(TOKEN_FILE) ? readFileSync(TOKEN_FILE, 'utf8') : ''
  return fetch(`${DRIVER}${path}`, { ...init, headers: { 'x-badger-driver': token } }).catch(() => {
    throw new Error(`The test app isn't running (nothing on ${DRIVER}). Start it with: node scripts/app-test.mjs start`)
  })
}

async function json(path, init) {
  const res = await driver(path, init)
  if (!res.headers.get('content-type')?.includes('json')) throw new Error(`The driver said ${res.status}: ${await res.text()}`)
  const answer = await res.json()
  console.log(JSON.stringify(answer.ok === false ? answer : answer.value ?? answer, null, 2))
  if (answer.ok === false) process.exitCode = 1
}

if (command === 'start') await start()
else if (command === 'run') await json('/eval', { method: 'POST', body: args.join(' ') })
else if (command === 'goto') await json('/navigate', { method: 'POST', body: args[0] })
else if (command === 'status') await json('/status')
else if (command === 'front') await json('/front', { method: 'POST' })
else if (command === 'shot') {
  const res = await driver('/screenshot')
  if (!res.ok) throw new Error(`The driver said ${res.status}: ${await res.text()}`)
  const file = args[0] ?? join(SCRATCH, 'shot.png')
  mkdirSync(SCRATCH, { recursive: true })
  writeFileSync(file, Buffer.from(await res.arrayBuffer()))
  console.log(file)
} else {
  console.log(readFileSync(new URL(import.meta.url), 'utf8').split('\n\n')[0].replace(/^\/\/ ?/gm, ''))
  process.exitCode = command ? 1 : 0
}
