/**
 * Updates for a Linux install (scripts/linux/install.sh): each version in <install>/versions/<version> (~/.badger, so
 * no root is needed), and <install>/current pointing at the one that runs. Checked at start and every few hours
 * against the latest GitHub release (latest-linux.json, from .github/workflows/release.yml), a newer release is
 * downloaded and unpacked beside this one, and the page offers to restart into it: current is pointed at it and
 * Badger exits, for its systemd user service to start it again. That stops the chats running here, so it's never done unasked.
 *
 * Off anywhere else: a checkout, the Docker image, the macOS app (which updates itself), or a build not run by
 * systemd, which wouldn't start it again.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream, existsSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { newer } from '../shared/versions.ts'
import { REPO } from './env.ts'
import type { Route } from './hub/http.ts'

/**
 * Whether systemd started this Badger, so starts it again when it exits: it sets INVOCATION_ID for what it starts.
 * Taken out of the environment as this loads, before the terminals and Claude are given it (server/index.ts), so a
 * Badger started from one of them isn't taken for the service.
 */
const SERVICE = Boolean(process.env.INVOCATION_ID)
delete process.env.INVOCATION_ID

const CHECK_EVERY_MS = 6 * 60 * 60 * 1000
/** The version builds made outside a release have (releases set theirs): they don't update. */
const UNRELEASED = '0.0.0'
/** Where releases are published, as GitHub lays them out: another to follow a fork's. */
const RELEASES = process.env.BADGER_RELEASES || 'https://github.com/ria8651/badger/releases'
/** Unpacked but not yet complete; anything left so was cut off, and is cleared at start. */
const PARTIAL = '.partial'
/** How long the manifest, and then the whole build, get to download before it's given up on till the next check. */
const MANIFEST_TIMEOUT_MS = 30 * 1000
const DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000
/** What a release's version and its build's commit look like: they name its folder, so nothing else is let through. */
const VERSION = /^\d+\.\d+\.\d+$/
const COMMIT = /^[0-9a-f]{12}$/

/** What release.yml publishes for Linux: the version, its CHANGELOG.md, and, per arch, its build. */
interface Manifest {
  version: string
  notes?: string
  files: Record<string, { url: string; sha256: string }>
}

/** An update downloaded and waiting: its version, and the changelog it came with, for the page to show what's new. */
export interface Pending {
  version: string
  notes?: string
}

export class Updater {
  /** <install>, when this Badger runs from <install>/current under systemd; otherwise updates are off. */
  private readonly install: string | undefined
  /** This build's folder in <install>/versions. */
  private readonly self = realpathSync(dirname(REPO))
  readonly version: string = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).version
  /** The version downloaded and waiting, and its folder. */
  private ready: (Pending & { dir: string }) | undefined
  private checking: Promise<void> | undefined

  constructor(private readonly onReady: (update: Pending) => void) {
    this.install = installedAt(this.self, this.version)
  }

  /** Whether this Badger updates itself: a Linux install run by systemd. */
  get enabled(): boolean {
    return Boolean(this.install)
  }

  /** The update waiting for a restart, if there's one. */
  get pending(): Pending | undefined {
    return this.ready && { version: this.ready.version, notes: this.ready.notes }
  }

  /** Clears out old versions, then checks now and every few hours. */
  start(): void {
    if (!this.install) return
    try {
      this.prune()
    } catch (err) {
      console.error('Clearing out old versions failed:', err)
    }
    const check = () => void this.check().catch((err) => console.error('Checking for an update failed:', err))
    check()
    setInterval(check, CHECK_EVERY_MS).unref()
  }

  /** Downloads and unpacks the latest release if it's newer than this one and the one waiting. */
  check(): Promise<void> {
    this.checking ??= this.fetchLatest().finally(() => (this.checking = undefined))
    return this.checking
  }

  routes(): Route[] {
    return [
      ['POST', '/api/update', () => (this.restart() ? [202, null] : [409, { error: 'There’s no update waiting' }])],
      // Settings' Check for Updates: checks now, and says what's waiting, if anything, found now or before.
      [
        'POST',
        '/api/update/check',
        async () => {
          if (!this.install) return [409, { error: 'This Badger doesn’t update itself' }]
          try {
            await this.check()
          } catch (err) {
            return [502, { error: err instanceof Error ? err.message : String(err) }]
          }
          return [200, { pending: this.pending ?? null }]
        },
      ],
    ]
  }

  /**
   * Points current at the version waiting, and previous at this one (to go back to, kept till the next update), and
   * stops this Badger, for systemd to start the new one.
   */
  restart(): boolean {
    if (!this.install || !this.ready) return false
    pointTo(join(this.install, 'previous'), join('versions', basename(this.self)))
    pointTo(join(this.install, 'current'), join('versions', this.ready.dir))
    console.log(`Restarting into Badger ${this.ready.version}`)
    // As systemd stopping it does, so chats are closed the same way; it's started again, on the new version.
    setTimeout(() => process.kill(process.pid, 'SIGTERM'), 100)
    return true
  }

  private async fetchLatest(): Promise<void> {
    const install = this.install
    if (!install) return
    const res = await fetch(`${RELEASES}/latest/download/latest-linux.json`, { signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS) })
    if (!res.ok) throw new Error(`latest-linux.json: ${res.status} ${res.statusText}`)
    const latest = (await res.json()) as Manifest
    if (typeof latest.version !== 'string' || !VERSION.test(latest.version)) throw new Error(`latest-linux.json has no version: ${JSON.stringify(latest.version)}`)
    if (!newer(latest.version, this.ready?.version ?? this.version)) return
    const file = latest.files[process.arch]
    if (!file) throw new Error(`Badger ${latest.version} has no build for ${process.arch}`)
    const update: Pending = { version: latest.version, notes: typeof latest.notes === 'string' ? latest.notes : undefined }

    const versions = join(install, 'versions')
    // There already, e.g. what was gone back from, or downloaded before a restart: offered again as it is.
    const there = readdirSync(versions).find((name) => name.startsWith(`${latest.version}-`) && !name.endsWith(PARTIAL))
    if (there) return this.offer(update, await startable(join(versions, there), there))
    const partial = join(versions, `${latest.version}${PARTIAL}`)
    rmSync(partial, { recursive: true, force: true })
    await mkdir(partial, { recursive: true })
    try {
      const archive = join(partial, basename(new URL(file.url).pathname))
      await download(file.url, archive, file.sha256)
      await promisify(execFile)('tar', ['-xzf', archive, '-C', partial, '--strip-components=1'])
      rmSync(archive)
      const commit = readFileSync(join(partial, 'COMMIT'), 'utf8').trim().slice(0, 12)
      if (!COMMIT.test(commit)) throw new Error(`Badger ${latest.version}'s build has no commit`)
      // As install.sh names it.
      const dir = `${latest.version}-${commit}`
      rmSync(join(versions, dir), { recursive: true, force: true })
      renameSync(partial, join(versions, dir))
      this.offer(update, await startable(join(versions, dir), dir))
    } catch (err) {
      rmSync(partial, { recursive: true, force: true })
      throw err
    }
  }

  /** Makes `dir` the version waiting, in place of one downloaded before it, which won't be needed now. */
  private offer(update: Pending, dir: string): void {
    if (this.ready && this.ready.dir !== dir) rmSync(join(this.install!, 'versions', this.ready.dir), { recursive: true, force: true })
    this.ready = { ...update, dir }
    console.log(`Badger ${update.version} is ready to restart into`)
    this.onReady(update)
  }

  /**
   * Keeps this version, the one it replaced (previous, to go back to), the newest one newer than it (a download not
   * yet restarted into, so it isn't fetched again), and any a process is still running from, like the terminals'
   * host, which outlives restarts; removes the rest, with any download that was cut off.
   */
  private prune(): void {
    const versions = realpathSync(join(this.install!, 'versions'))
    const names = readdirSync(versions).filter((name) => !name.endsWith(PARTIAL))
    const ahead = names.map((name) => name.split('-')[0]).filter((v) => newer(v, this.version)).sort((a, b) => (newer(a, b) ? -1 : 1))[0]
    const keep = new Set([basename(this.self), ...running(versions), ...names.filter((name) => ahead && name.startsWith(`${ahead}-`))])
    try {
      keep.add(basename(realpathSync(join(this.install!, 'previous'))))
    } catch {
      // There's none before the first update.
    }
    for (const name of readdirSync(versions)) if (!keep.has(name)) rmSync(join(versions, name), { recursive: true, force: true })
  }
}

/** `link` pointing at `target`, swapped in whole, so it's never missing. */
function pointTo(link: string, target: string): void {
  const next = `${link}.next`
  rmSync(next, { force: true })
  symlinkSync(target, next)
  renameSync(next, link)
}

/** The folders in `versions` that this user's running processes were started from. */
function running(versions: string): string[] {
  const found = new Set<string>()
  for (const pid of readdirSync('/proc')) {
    if (!/^\d+$/.test(pid)) continue
    try {
      const exe = readlinkSync(`/proc/${pid}/exe`)
      if (exe.startsWith(`${versions}/`)) found.add(exe.slice(versions.length + 1).split('/')[0])
    } catch {
      // Another user's, or gone.
    }
  }
  return [...found]
}

/** <install> when `self` is the version <install>/current points to, run by systemd, and a release. */
function installedAt(self: string, version: string): string | undefined {
  const install = process.env.BADGER_INSTALL
  if (process.platform !== 'linux' || !install || !SERVICE || version === UNRELEASED) return undefined
  try {
    return realpathSync(join(install, 'current')) === realpathSync(self) && existsSync(join(install, 'versions')) ? install : undefined
  } catch {
    return undefined
  }
}

/**
 * `name`, once its Node has been seen to start here, so an update that couldn't (needing a library this machine
 * hasn't got, say) is never offered, as restarting into it would leave Badger down.
 */
async function startable(dir: string, name: string): Promise<string> {
  try {
    await promisify(execFile)(join(dir, 'bin/node'), ['--version'], { timeout: 30 * 1000 })
  } catch (err) {
    throw new Error(`Badger ${name} can't start here, so it isn't offered: ${(err as { stderr?: string }).stderr?.trim() || err}`)
  }
  return name
}

/** `url` into `path`, checked against its sha256 as it goes. */
async function download(url: string, path: string, sha256: string): Promise<void> {
  const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) })
  if (!res.ok || !res.body) throw new Error(`${url}: ${res.status} ${res.statusText}`)
  const body = res.body
  const hash = createHash('sha256')
  await pipeline(async function* () {
    for await (const chunk of body) {
      hash.update(chunk)
      yield chunk
    }
  }, createWriteStream(path))
  if (hash.digest('hex') !== sha256) throw new Error(`${basename(path)} doesn't match its checksum`)
}
