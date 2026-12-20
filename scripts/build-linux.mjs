// Builds Badger for Linux, for this machine's arch: the web app, the server with its production dependencies, Node,
// the launcher (scripts/linux/badger) and the installer (scripts/linux/install.sh), packed as
// build/badger-linux-<arch>.tar.gz with its checksum beside it. Installed, it lives in <install>/versions/<version>,
// and updates itself from the GitHub releases (server/update.ts).
//
//   build/linux/
//     bin/badger, bin/node, bin/claude
//     app/                 the server, as the macOS app has it
//     lib/node_modules/    playwright-core, for Claude's scripts to drive a headless Chromium with
//     install.sh
//     COMMIT
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { officialNode, run, stageServer } from './stage.mjs'

/** The headless browser library Claude's scripts use, as the Dockerfile has it. */
const PLAYWRIGHT = 'playwright-core@1.64.0'
const STAGE = 'build/linux'

if (process.platform !== 'linux') {
  console.error('Build it on Linux: the dependencies installed are the ones for the machine building it.')
  process.exit(1)
}
const arch = process.arch
const archive = `build/badger-linux-${arch}.tar.gz`

run('pnpm', ['build'])

rmSync(STAGE, { recursive: true, force: true })
mkdirSync(join(STAGE, 'bin'), { recursive: true })
stageServer(join(STAGE, 'app'))

copyFileSync(join(await officialNode(), 'bin/node'), join(STAGE, 'bin/node'))
chmodSync(join(STAGE, 'bin/node'), 0o755)
copyFileSync('scripts/linux/badger', join(STAGE, 'bin/badger'))
copyFileSync('scripts/linux/install.sh', join(STAGE, 'install.sh'))
for (const file of ['bin/badger', 'install.sh']) chmodSync(join(STAGE, file), 0o755)

// `claude` for the terminals (logging in, the CLI itself): the Agent SDK's own binary, for glibc (not musl).
const sdks = readdirSync(join(STAGE, 'app/node_modules/@anthropic-ai')).filter((name) => /^claude-agent-sdk-linux-[^-]+$/.test(name))
if (sdks.length !== 1) throw new Error(`Expected one Claude binary for this machine, found: ${sdks.join(', ') || 'none'}`)
symlinkSync(`../app/node_modules/@anthropic-ai/${sdks[0]}/claude`, join(STAGE, 'bin/claude'))

run('npm', ['install', '--prefix', join(STAGE, 'lib'), '--no-save', '--no-package-lock', '--no-audit', '--no-fund', PLAYWRIGHT])
rmSync(join(STAGE, 'lib/node_modules/.bin'), { recursive: true, force: true })
rmSync(join(STAGE, 'lib/package.json'), { force: true })

const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
writeFileSync(join(STAGE, 'COMMIT'), `${commit}\n`)

// One top folder, badger/, so it unpacks into a folder of its own.
run('tar', ['-czf', archive, '--owner=0', '--group=0', '--transform=s,^linux,badger,', '-C', 'build', 'linux'])
const sum = createHash('sha256').update(readFileSync(archive)).digest('hex')
writeFileSync(`${archive}.sha256`, `${sum}  badger-linux-${arch}.tar.gz\n`)
const { version } = JSON.parse(readFileSync('package.json', 'utf8'))
console.log(`==> ${archive} (Badger ${version}, sha256 ${sum})`)
