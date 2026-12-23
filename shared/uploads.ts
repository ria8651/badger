import type { Upload } from './protocol.ts'

/*
 * Files attached to a message by path, not put in it: each is on the chat's machine, and the message says where, tagged
 * after what was typed, so the transcript can show them as chips (splitUploads) and Claude reads only what it needs.
 */

/** A file as it went with a message: where it is on the chat's machine. */
export type SentUpload = Pick<Upload, 'name' | 'size'> & { path: string }

const LEAD = 'Files I attached. They’re in a temporary folder: move or copy any that should be kept.'

const nameOf = (path: string) => path.split('/').pop()!
/** What a message with only files says, which names a chat it starts: Claude Code passes over ones that start with a tag. */
const onlyFiles = (uploads: { path: string }[]) => `Attached: ${uploads.map((u) => nameOf(u.path)).join(', ')}`

/** A message with the files that go with it after it. */
export const uploadsMessage = (text: string, uploads: { path: string; size: number }[]): string =>
  uploads.length
    ? `${text || onlyFiles(uploads)}\n\n<uploads>${LEAD}\n${uploads.map((u) => `<upload path="${u.path}" bytes="${u.size}" />`).join('\n')}\n</uploads>`
    : text

const UPLOADS = /^<uploads>[^<]*((?:<upload path="[^"]*" bytes="\d+" \/>\n)+)<\/uploads>$/
const UPLOAD = /<upload path="([^"]*)" bytes="(\d+)" \/>/g

/** A message's text without the files tagged after it, and the files. */
export function splitUploads(text: string): { text: string; uploads: SentUpload[] } {
  const at = text.lastIndexOf('<uploads>')
  const tagged = at < 0 ? null : text.slice(at).trimEnd().match(UPLOADS)
  if (!tagged) return { text, uploads: [] }
  const uploads = [...tagged[1].matchAll(UPLOAD)].map(([, path, size]) => ({ name: nameOf(path), path, size: Number(size) }))
  const typed = text.slice(0, at).trimEnd()
  return { text: typed === onlyFiles(uploads) ? '' : typed, uploads }
}
