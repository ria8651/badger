import { createSignal, type Component } from 'solid-js'
import { api } from './api.ts'
import { CodeXml, FolderOpen } from './icons.ts'
import { LOCAL, machineOf } from './machines.ts'
import { config } from './stores/config.ts'

/** A file or folder on a machine, to open outside Badger. */
export interface Target {
  path: string
  /** The hub's own when absent. */
  machine?: string
}

/** Somewhere outside Badger a file or folder can open. */
export interface Opener {
  id: string
  label: string
  icon: Component<{ class?: string }>
  /** Opens it; throws to say why it couldn't. */
  open: (t: Target) => void | Promise<void>
}

/** Editors that open a path from a link of their own: `<scheme>://file/<path>`. */
export const EDITORS = [
  { id: 'vscode', name: 'VS Code' },
  { id: 'cursor', name: 'Cursor' },
  { id: 'windsurf', name: 'Windsurf' },
  { id: 'zed', name: 'Zed' },
] as const

export type EditorId = (typeof EDITORS)[number]['id'] | 'none'

const EDITOR_KEY = 'badger.editor'
const stored = localStorage.getItem(EDITOR_KEY)
const [editor, setEditorSignal] = createSignal<EditorId>(stored === 'none' || EDITORS.some((e) => e.id === stored) ? (stored as EditorId) : 'vscode')
export { editor }

/** The editor files and folders open in, or none to not offer one: kept in this browser, as it's this computer's. */
export function setEditor(next: EditorId): void {
  setEditorSignal(next)
  localStorage.setItem(EDITOR_KEY, next)
}

/** A path as a URI's: forward slashes, each part escaped, and a Windows drive after a slash of its own. */
function uriPath(path: string): string {
  const p = path.replace(/\\/g, '/')
  const drive = /^[A-Za-z]:/.exec(p)?.[0] ?? ''
  return `${drive ? '/' : ''}${drive}${p.slice(drive.length).split('/').map(encodeURIComponent).join('/')}`
}

/**
 * Opens it in the editor by its link, which the browser hands to whatever registered the scheme, and the app to the
 * OS (app/src/window.rs). Nothing checks the path is on this computer: if it isn't, the editor says it can't find it.
 */
const inEditor = (scheme: string) => (t: Target) => {
  location.href = `${scheme}://file${uriPath(t.path)}`
}

/** What the hub's machine calls its file manager. */
function fileManager(): string {
  const platform = machineOf(LOCAL)?.platform
  return platform === 'darwin' ? 'Finder' : platform === 'win32' ? 'Explorer' : 'file manager'
}

/**
 * Where a file or folder can open from this browser. Only the hub's own machine's show in its file manager, and only
 * with this browser on it, as the window opens there.
 */
export function openersFor(t: Target): Opener[] {
  const out: Opener[] = []
  const e = EDITORS.find((e) => e.id === editor())
  if (e) out.push({ id: e.id, label: `Open in ${e.name}`, icon: CodeXml, open: inEditor(e.id) })
  if (config()?.local && (t.machine || LOCAL) === LOCAL) {
    out.push({ id: 'reveal', label: `Show in ${fileManager()}`, icon: FolderOpen, open: (t) => api.reveal(t.path) })
  }
  return out
}
