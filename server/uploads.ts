import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { dirname, extname, join, resolve } from 'node:path'
import { BadRequest } from './errors.ts'

/** Longest name kept, in characters, so it fits a filesystem's 255 bytes whatever it's written in. */
const NAME_MAX = 60
const EXT_MAX = 15

/**
 * A file's name as it's kept: nothing that would end the tag its path goes to Claude in (shared/uploads.ts), and no
 * " @", which Claude Code would read as the start of a mention.
 */
export function safeName(name: string): string {

  const clean = name.replace(/[\x00-\x1f\x7f/\\"<>]/g, '_').replace(/\s@/g, '_@').trim()
  const ext = extname(clean).slice(0, EXT_MAX)
  const stem = clean.slice(0, clean.length - extname(clean).length)
  const kept = [...stem].slice(0, NAME_MAX).join('') + ext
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
