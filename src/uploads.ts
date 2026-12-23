import { createSignal } from 'solid-js'
import { socket } from './api.ts'

/** A file on its way to the hub, which puts it in the chat's draft once it's all there. */
export interface Uploading {
  key: number
  name: string
  size: number
  /** 0 to 1. */
  progress: number
  cancel: () => void
}

/** By chat, and not kept by its composer: they carry on while another chat is open. */
const [uploading, setUploading] = createSignal<Record<string, Uploading[]>>({})
const NONE: Uploading[] = []
export const uploadingIn = (sessionId: string) => uploading()[sessionId] ?? NONE

export const cancelUploads = (sessionId: string) => uploadingIn(sessionId).forEach((u) => u.cancel())

const change = (sessionId: string, f: (list: Uploading[]) => Uploading[]) => setUploading((all) => ({ ...all, [sessionId]: f(all[sessionId] ?? NONE) }))
let keys = 0

/** How long an uploaded file is waited for in the draft. A chat that's no longer open isn't told of it. */
const SHOWN_MS = 3000

/** Attaches a file to a chat's draft. Settles once it's there, or it was cancelled. */
export function uploadFile(sessionId: string, file: File): Promise<void> {
  // Not fetch, which can't say how much has been sent.
  const xhr = new XMLHttpRequest()
  const key = keys++
  // It's in the draft by the time the hub answers, but can show there after: until then it's still uploading, so a
  // message sent between the two can't go without it.
  const inDraft = new Set<string>()
  let shown = () => {}
  const off = socket.on((e) => {
    if (e.type !== 'draft' || e.sessionId !== sessionId) return
    for (const u of e.uploads ?? []) inDraft.add(u.id)
    shown()
  })
  change(sessionId, (list) => [...list, { key, name: file.name, size: file.size, progress: 0, cancel: () => xhr.abort() }])
  return new Promise<void>((resolve, reject) => {
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total) change(sessionId, (list) => list.map((u) => (u.key === key ? { ...u, progress: e.loaded / e.total } : u)))
    }
    xhr.onload = () => {
      let answer: { id?: string; error?: string } = {}
      try {
        answer = JSON.parse(xhr.responseText)
      } catch {}
      if (xhr.status >= 300) return reject(new Error(answer.error ?? `${xhr.status} ${xhr.statusText}`))
      shown = () => inDraft.has(answer.id!) && resolve()
      shown()
      setTimeout(resolve, SHOWN_MS)
    }
    // A folder is dropped as a file that can't be read, which fails here too.
    xhr.onerror = () => reject(new Error('It couldn’t be read, or the connection dropped'))
    xhr.onabort = () => resolve()
    xhr.open('POST', `/api/sessions/${sessionId}/uploads?${new URLSearchParams({ name: file.name })}`)
    xhr.setRequestHeader('content-type', 'application/octet-stream')
    xhr.send(file)
  }).finally(() => {
    off()
    change(sessionId, (list) => list.filter((u) => u.key !== key))
  })
}
