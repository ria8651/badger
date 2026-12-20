// Runs a dev build of the app beside the installed one, and drives it from scripts, e.g. for Claude to try a change in
// WebKit as the app shows it. The dev build is "Badger Dev" (app/tauri.dev.json): its own id, so its own settings, logs
// and Keychain prompts, opening a Badger served from this checkout as its hub rather than starting its own.
//
//   node scripts/app.mjs serve [--port 3101] [--real]
//       this checkout's server (without dev-server.mjs's reload on Enter) and page, data kept apart in /tmp/badger-dev,
//       playing scripted turns instead of Claude Code (server/fakeClaude.ts) unless --real; the page is on the
//       server's port + 2001 (5102)
//   node scripts/app.mjs dev [--hub http://localhost:5102]
//       builds and opens Badger Dev at the hub, listening for the commands below on BADGER_DRIVE_PORT (3199). It
//       doesn't rebuild on changes, as a cargo wrapper like kache can leave the old app running: run it again
//   node scripts/app.mjs js '() => document.title'     (or: js -f script.js)
//       calls the function in the window's page, awaited, and prints what it returns as JSON
//   node scripts/app.mjs show
//       brings the window to the front: WebKit slows the timers of a page it can't see
//   node scripts/app.mjs shot out.png
//       screenshots the window, as it is on screen
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const DRIVE = `http://127.0.0.1:${process.env.BADGER_DRIVE_PORT ?? 3199}`
const DEV_CONFIG = join(ROOT, 'app/tauri.dev.json')
const USAGE = 'usage: node scripts/app.mjs serve | dev | js <function> | js -f <file> | show | shot <file.png>'
const [command, ...args] = process.argv.slice(2)
const option = (name, fallback) => (args.includes(name) ? (args[args.indexOf(name) + 1] ?? fallback) : fallback)

const run = (cmd, argv, env) => {
  const child = spawn(cmd, argv, { cwd: ROOT, stdio: 'inherit', env: { ...process.env, ...env } })
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig))
  child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)))
}

/** Asks Badger Dev something: undefined when it answers with nothing. The header's what lets it (app/src/drive.rs). */
async function drive(path, body) {
  const init = { method: body === undefined ? 'GET' : 'POST', body, headers: { 'X-Badger-Drive': '1' } }
  const res = await fetch(DRIVE + path, init).catch(() => {
    throw new Error(`Nothing answers at ${DRIVE}: start Badger Dev with \`node scripts/app.mjs dev\``)
  })
  const text = await res.text()
  try {
    return text ? JSON.parse(text) : undefined
  } catch {
    throw new Error(`Badger Dev answered ${res.status}: ${text}`)
  }
}

switch (command) {
  case 'serve': {
    const port = Number(option('--port', 3101))
    const data = '/tmp/badger-dev'
    for (const dir of ['data', 'scratch', 'workspace']) mkdirSync(join(data, dir), { recursive: true })
    const env = { PORT: String(port), DATA_DIR: join(data, 'data'), SCRATCH_DIR: join(data, 'scratch'), WORKSPACE_DIR: join(data, 'workspace') }
    if (!args.includes('--real')) env.BADGER_FAKE_CLAUDE = '1'
    run('pnpm', ['exec', 'concurrently', '-k', '-n', 'server,web', 'tsx server/index.ts', `vite --port ${port + 2001} --strictPort`], env)
    break
  }
  case 'dev': {
    // Its settings, where the Connection menu would keep them: the hub to open.
    const dir = join(homedir(), 'Library/Application Support', JSON.parse(readFileSync(DEV_CONFIG, 'utf8')).identifier)
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'app.json')
    let config = {}
    try {
      config = JSON.parse(readFileSync(file, 'utf8'))
    } catch {}
    // The hub, as one called Dev, kept beside any others added from its Connection menu (bar one at its address).
    const dev = { id: 'dev', name: 'Dev', url: option('--hub', 'http://localhost:5102'), runner: false }
    const origin = (url) => URL.canParse(url) && new URL(url).origin
    const hubs = [dev, ...(config.hubs ?? []).filter((hub) => hub.id !== dev.id && origin(hub.url) !== origin(dev.url))]
    writeFileSync(file, JSON.stringify({ ...config, hubs, open: dev.id }, null, 2) + '\n')
    run('pnpm', ['exec', 'tauri', 'dev', '--no-watch', '--config', DEV_CONFIG], { BADGER_DRIVE_PORT: new URL(DRIVE).port })
    break
  }
  case 'js': {
    const source = args[0] === '-f' ? args[1] && readFileSync(args[1], 'utf8') : args[0]
    if (!source) {
      console.error(USAGE)
      process.exit(1)
    }
    const result = await drive('/run', source)
    if (!result.ok) {
      console.error(result.error)
      process.exit(1)
    }
    console.log(JSON.stringify(result.value, null, 2))
    break
  }
  case 'show':
    await drive('/show', '')
    break
  case 'shot': {
    const { id } = await drive('/window')
    if (!id) throw new Error("Badger Dev didn't say which window it is")
    execFileSync('screencapture', ['-x', '-o', `-l${id}`, args[0] ?? 'app.png'], { stdio: 'inherit' })
    console.log(args[0] ?? 'app.png')
    break
  }
  default:
    console.error(USAGE)
    process.exit(1)
}
