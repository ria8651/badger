import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Upload } from '../../shared/protocol.ts'
import type { SentUpload } from '../../shared/uploads.ts'
import { BadRequest } from '../errors.ts'
import type { RunnerApi } from '../runnerProtocol.ts'

/** How much of a file goes to a runner at once. Each piece waits for the last, so the rest of what's on the link gets through between them. */
const PIECE = 1024 * 1024
/** Files no draft has by this long after they came are dropped as the hub starts, e.g. ones it stopped while taking. */
const ORPHAN_MS = 24 * 60 * 60 * 1000

/**
 * Files attached to drafts, held on the hub until their message is sent: where a chat will run can change until then.
 * Then each goes to the chat's machine, and isn't kept here.
 */
export class HeldUploads {
  constructor(
    private dir: string,
    /** The ids of those in drafts. */
    kept: Set<string>,
  ) {
    mkdirSync(dir, { recursive: true })
    for (const id of readdirSync(dir)) {
      if (!kept.has(id) && Date.now() - statSync(join(dir, id)).mtimeMs > ORPHAN_MS) rmSync(join(dir, id), { force: true })
    }
  }

  async take(name: string, body: Readable): Promise<Upload> {
    const id = randomUUID()
    const file = join(this.dir, id)
    try {
      await pipeline(body, createWriteStream(file, { flags: 'wx' }))
      return { id, name, size: (await stat(file)).size }
    } catch (err) {
      await rm(file, { force: true })
      throw err
    }
  }

  /** Puts these on a chat's machine, and says where each is there. They're still held after, in case the message doesn't go. */
  async deliver(uploads: Upload[], runner: Pick<RunnerApi, 'writeUpload'>): Promise<SentUpload[]> {
    const sent: SentUpload[] = []
    for (const { id, name, size, path } of uploads) sent.push({ name, size, path: path ?? (await this.copy(id, name, runner)) })
    return sent
  }

  private async copy(id: string, name: string, runner: Pick<RunnerApi, 'writeUpload'>): Promise<string> {
    const file = join(this.dir, id)
    await stat(file).catch(() => {
      throw new BadRequest(`${name} isn't here any more; attach it again`)
    })
    let path: string | null = null
    for await (const piece of createReadStream(file, { highWaterMark: PIECE })) path = await runner.writeUpload(name, path, (piece as Buffer).toString('base64'))
    // An empty file has no pieces.
    return path ?? runner.writeUpload(name, null, '')
  }

  drop(uploads: Upload[]): void {
    // Ones taken back from a queued message are only on the chat's machine.
    for (const { id, path } of uploads) if (!path) rmSync(join(this.dir, id), { force: true })
  }
}
