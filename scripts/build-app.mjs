// Builds Badger.app: the web app, the server with its production dependencies and Node, staged in
// app/resources, bundled by Tauri, then signed (see scripts/make-cert.sh).
//
//   --dmg       also make a disk image, in app/target/release/bundle/dmg
//   --release   fail rather than sign ad-hoc when the certificate's missing
//   --updater   also pack the app for the updater, Badger.app.tar.gz, signed with the update key (see below)
//
// Anything else goes to `tauri build`.
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { officialNode, run, stageServer } from './stage.mjs'

const STAGE = 'app/resources'
const BUNDLE = 'app/target/release/bundle'
const APP = join(BUNDLE, 'macos/Badger.app')
const IDENTITY = process.env.BADGER_SIGN_IDENTITY || 'Badger'

const args = process.argv.slice(2)
const flag = (name) => args.includes(name)
const succeeds = (cmd, argv) => {
  try {
    execFileSync(cmd, argv, { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

run('pnpm', ['build'])

rmSync(STAGE, { recursive: true, force: true })
stageServer(join(STAGE, 'badger'))
copyFileSync(join(await officialNode(), 'bin/node'), join(STAGE, 'node'))
chmodSync(join(STAGE, 'node'), 0o755)

// Tauri copies the resources next to the binary too, and can't copy over a read-only file an earlier build left.
for (const name of ['badger', 'node']) rmSync(join('app/target/release', name), { recursive: true, force: true })

run('pnpm', ['exec', 'tauri', 'build', '--config', 'app/tauri.bundle.json', ...args.filter((a) => !['--dmg', '--release', '--updater'].includes(a))])

// Signed with the certificate, what you've allowed the app (like ~/Documents) carries over to the next build;
// signed ad-hoc, it's asked again every time. --deep signs the Node and Claude binaries inside it too.
if (succeeds('security', ['find-certificate', '-c', IDENTITY])) {
  console.log(`==> signing as "${IDENTITY}"`)
  run('codesign', ['--force', '--deep', '--timestamp=none', '--sign', IDENTITY, APP])
} else if (flag('--release')) {
  console.error(`No certificate named "${IDENTITY}" to sign with: see scripts/make-cert.sh.`)
  process.exit(1)
} else {
  console.warn(`==> signing ad-hoc, as there's no certificate named "${IDENTITY}" (scripts/make-cert.sh makes one)`)
  run('codesign', ['--force', '--deep', '--sign', '-', APP])
}
run('codesign', ['--verify', '--deep', '--strict', APP])

// What the app's updater downloads, packed after signing so it's the signed app. The update key that signs it is
// the TAURI_SIGNING_PRIVATE_KEY secret in CI, or ~/.tauri/badger-updater.key here; the app has its public half
// (tauri.conf.json) and won't install anything else.
if (flag('--updater')) {
  const archive = join(BUNDLE, 'macos/Badger.app.tar.gz')
  execFileSync('tar', ['-czf', archive, '-C', join(BUNDLE, 'macos'), 'Badger.app'], { stdio: 'inherit', env: { ...process.env, COPYFILE_DISABLE: '1' } })
  const key = process.env.TAURI_SIGNING_PRIVATE_KEY ? [] : ['-f', join(homedir(), '.tauri/badger-updater.key')]
  execFileSync('pnpm', ['exec', 'tauri', 'signer', 'sign', ...key, archive], {
    stdio: 'inherit',
    env: { TAURI_SIGNING_PRIVATE_KEY_PASSWORD: '', ...process.env },
  })
}

// Made here rather than by Tauri, whose disk image scripts the Finder to lay its window out.
if (flag('--dmg')) {
  const { version } = JSON.parse(readFileSync('package.json', 'utf8'))
  const contents = join(BUNDLE, 'dmg-contents')
  const arch = process.arch === 'arm64' ? 'aarch64' : process.arch
  const dmg = join(BUNDLE, `dmg/Badger_${version}_${arch}.dmg`)
  rmSync(contents, { recursive: true, force: true })
  mkdirSync(contents, { recursive: true })
  mkdirSync(join(BUNDLE, 'dmg'), { recursive: true })
  run('ditto', [APP, join(contents, 'Badger.app')])
  symlinkSync('/Applications', join(contents, 'Applications'))
  run('hdiutil', ['create', '-volname', 'Badger', '-srcfolder', contents, '-format', 'UDZO', '-ov', dmg])
  rmSync(contents, { recursive: true, force: true })
}
