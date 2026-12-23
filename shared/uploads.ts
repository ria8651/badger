import type { Upload } from './protocol.ts'

/*
 * Files attached to a message by path, not put in it: each is on the chat's machine, and the message says where, tagged
 * after what was typed, so the transcript can show them as chips (splitUploads) and Claude reads only what it needs.
 */

/** A file as it went with a message: where it is on the chat's machine. */
export type SentUpload = Pick<Upload, 'name' | 'size'> & { path: string }

const LEAD = 'Files I attached. They’re in a temporary folder: move or copy any that should be kept.'

/** A message with the files that go with it after it. */
export const uploadsMessage = (text: string, uploads: { path: string; size: number }[]): string =>
  uploads.length
    ? [text, `<uploads>${LEAD}\n${uploads.map((u) => `<upload path="${u.path}" bytes="${u.size}" />`).join('\n')}\n</uploads>`].filter(Boolean).join('\n\n')
    : text

const UPLOADS = /\s*<uploads>[^<]*((?:<upload path="[^"]*" bytes="\d+" \/>\s*)+)<\/uploads>\s*$/
const UPLOAD = /<upload path="([^"]*)" bytes="(\d+)" \/>/g

/** A message's text without the files tagged after it, and the files. */
export function splitUploads(text: string): { text: string; uploads: SentUpload[] } {
  const tagged = text.match(UPLOADS)
  if (!tagged) return { text, uploads: [] }
  const uploads = [...tagged[1].matchAll(UPLOAD)].map(([, path, size]) => ({ name: path.split('/').pop()!, path, size: Number(size) }))
  return { text: text.slice(0, tagged.index), uploads }
}

/** Whether text that starts with a tag is what the user sent all the same: comments (shared/comments.ts) or files. */
export const isUserTagged = (text: string) => /^\s*<(comments|uploads)>/.test(text)
