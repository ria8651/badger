import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { dirname, extname, join, resolve } from 'node:path'
import { BadRequest } from './errors.ts'

/** Longest name kept and its extension, in bytes, which with a number between fit a filesystem's 255. */
const STEM_MAX = 180
const EXT_MAX = 40

/** Text cut to this many bytes, between characters. */
function clip(text: string, max: number): string {
  let bytes = 0
  let out = ''
  for (const c of text) {
    bytes += Buffer.byteLength(c)
    if (bytes > max) break
    out += c
  }
  return out
}

/**
 * A file's name as it's kept: nothing that would end the tag its path goes to Claude in (shared/uploads.ts), and no
 * " @", which Claude Code would read as the start of a mention.
 */
export function safeName(name: string): string {

  const clean = name.replace(/[\x00-\x1f\x7f/\\"<>]/g, '_').replace(/\s@/g, '_@').trim()
  const ext = extname(clean)
  const kept = clip(clean.slice(0, clean.length - ext.length), STEM_MAX) + clip(ext, EXT_MAX)
  return /^\.*$/.test(kept) ? 'file' : kept
}

/**
 * Writes the next piece of an upload in `dir`, all of them in one folder. Without a path it's the first, which makes
 * the file, numbered if there's one of that name. Returns the file's path, for the pieces after it.
 */
export async function writeUpload(dir: string, name: string, path: string | null, data: Buffer): Promise<string> {
  if (path !== null) {
    if (dirname(resolve(path)) !== resolve(dir)) throw new BadRequest(`${path} isn't an upload`)
    await appendFile(path, data)
    return path
  }
  await mkdir(dir, { recursive: true })
  const safe = safeName(name)
  const ext = extname(safe)
  for (let n = 1; ; n++) {
    const file = join(dir, n === 1 ? safe : `${safe.slice(0, safe.length - ext.length)}-${n}${ext}`)
    try {
      await writeFile(file, data, { flag: 'wx' })
      return file
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    }
  }
}
