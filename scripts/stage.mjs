// What the macOS app (build-app.mjs) and the Linux build (build-linux.mjs) both ship: the server with its production
// dependencies, and the Node it runs on.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const NODE_CACHE = 'build/node'
const NODE_VERSION = `v${readFileSync('.node-version', 'utf8').trim()}`

export const run = (cmd, argv, cwd = '.') => execFileSync(cmd, argv, { cwd, stdio: 'inherit' })

/** The server in `dir`, with the web app as last built (`pnpm build`) and its production dependencies. */
export function stageServer(dir) {
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  for (const path of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.json', 'server', 'shared', 'dist']) {
    // Not the fake Claude, which is for trying things out from a checkout (see server/fakeClaude.ts).
    cpSync(path, join(dir, path), { recursive: true, filter: (src) => !/^server\/fake[A-Z]\w*\.ts$/.test(src) })
  }
  // Hoisted, so the copy has real folders rather than pnpm's symlinks.
  run('pnpm', ['install', '--prod', '--frozen-lockfile', '--config.node-linker=hoisted'], dir)
  rmSync(join(dir, 'node_modules/.bin'), { recursive: true, force: true })
}

/**
 * nodejs.org's build of the Node .node-version pins, for this machine's OS and arch: downloaded once, checked against
 * its checksums, and returned as the folder it unpacked to (with bin/node in it). The server runs on the Node CI runs
 * too, so every build carries the same one, and on nodejs.org's: one file, where some installs, like Homebrew's, load
 * libnode and more from elsewhere.
 */
export async function officialNode() {
  const name = `node-${NODE_VERSION}-${process.platform}-${process.arch}`
  const dir = join(NODE_CACHE, name)
  if (existsSync(join(dir, 'bin/node'))) return dir
  const base = `https://nodejs.org/dist/${NODE_VERSION}`
  console.log(`==> downloading ${name} from nodejs.org`)
  const sums = await (await fetch(`${base}/SHASUMS256.txt`)).text()
  const expected = sums.split('\n').find((line) => line.endsWith(`  ${name}.tar.gz`))?.split(' ')[0]
  const res = await fetch(`${base}/${name}.tar.gz`)
  if (!res.ok || !expected) throw new Error(`No ${name}.tar.gz at ${base}`)
  const archive = Buffer.from(await res.arrayBuffer())
  if (createHash('sha256').update(archive).digest('hex') !== expected) throw new Error(`${name}.tar.gz doesn't match its checksum`)
  mkdirSync(NODE_CACHE, { recursive: true })
  const file = join(NODE_CACHE, `${name}.tar.gz`)
  writeFileSync(file, archive)
  run('tar', ['-xzf', file, '-C', NODE_CACHE])
  rmSync(file)
  return dir
}
