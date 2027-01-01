import { createSignal } from 'solid-js'
import { api, socket } from './api.ts'
import { LOCAL, machines } from './machines.ts'
import { config } from './stores/config.ts'

/**
 * The macOS app (app/ in this repo): what it offers the page, which app/inject.js puts on `window.badgerApp` before
 * the page loads. In a browser there's none of it, and the page carries on as a web page.
 */

interface BadgerApp {
  /** The count on the Dock icon; 0 clears it. */
  setBadge(count: number): void
  /** A macOS notification. Clicking it brings the window forward, then calls `onClick`. */
  notify(title: string, body: string, onClick: () => void): void
  /** Moves the window with the mouse, from a mousedown. */
  startDrag(): void
  /** Zooms the window, or puts it back, like double-clicking a title bar. */
  toggleZoom(): void
  /** Puts the traffic lights in the sidebar's bar: in from its left edge, and centred on its middle, in points. */
  placeTrafficLights(left: number, middle: number): void
  /** Whether the window's in full screen, where there are no traffic lights. Not in 0.8.0 or before. */
  isFullScreen?(): Promise<boolean | undefined>
  /** Calls `listener` once the window's in full screen, and that it isn't as it starts to leave. Not in 0.8.0 or before. */
  onFullScreen?(listener: (on: boolean) => void): void
  /** The version of an update that's downloaded and waiting to be installed, if there is one. */
  updateReady(): Promise<string | null | undefined>
  /** The update waiting, to show before restarting into it. Not in apps before 0.6.0. */
  updateInfo?(): Promise<AppUpdate | null | undefined>
  /** Looks for an update now, giving the version waiting, if one is; rejects saying why it couldn't. Not in apps before 0.7.2. */
  checkForUpdate?(): Promise<string | null | undefined>
  /** Calls `listener` once an update's downloaded. */
  onUpdateReady(listener: (version: string) => void): void
  /**
   * Installs the waiting update and starts the app again, asking first if that would stop chats, unless the page has
   * (`asked`).
   */
  restartToUpdate(asked?: boolean): void
  /** Calls `listener` when a frame in the page can't load, which WebKit leaves blank; returns a function that stops it. */
  onFrameFailed(listener: (failure: FrameFailure) => void): () => void
}

/** An update the app has waiting (app/src/updater.rs). */
export interface AppUpdate {
  version: string
  /** The app's version now. */
  current: string
  /** The CHANGELOG.md it was released with. */
  notes?: string | null
  /** Whether restarting would stop chats: the app's Badger's, or ones this Mac runs for a hub. */
  busy: boolean
}

/** Why a frame couldn't load, as WebKit put it. */
export interface FrameFailure {
  url: string
  /** NSURLErrorDomain, WebKitErrorDomain… */
  domain: string
  code: number
  message: string
}

declare global {
  interface Window {
    badgerApp?: BadgerApp
    /** The app calls this to show the update waiting, from its menu (app/src/updater.rs). */
    __badgerShowUpdate?: () => void
  }
}

export const app = window.badgerApp
// For what's styled differently in the app (src/index.css).
if (app) document.documentElement.dataset.app = ''

/**
 * The version of an update waiting to be installed: the app's, or a Linux install's, which the hub downloads itself
 * (server/update.ts), with the changelog the hub's came with. The sidebar offers to restart for it.
 */
const [updateReady, setUpdateReady] = createSignal<string>()
const [hubUpdate, setHubUpdate] = createSignal<{ version: string; notes?: string }>()
export { updateReady }
if (app) {
  void app.updateReady().then((version) => version && setUpdateReady(version))
  app.onUpdateReady(setUpdateReady)
}
socket.on((e) => {
  if (e.type !== 'update_ready') return
  setUpdateReady(e.version)
  setHubUpdate({ version: e.version, notes: e.notes })
})

/** Whether the update's shown, with what's new in it and a button to restart (UpdateDialog). App shows it. */
const [updateShown, setUpdateShown] = createSignal(false)
export { updateShown, setUpdateShown }
if (app) window.__badgerShowUpdate = () => setUpdateShown(true)

/** The update waiting, as the dialog shows it. */
export interface Update {
  /** Whose it is: the app's, or the hub's (a Linux install's, which the app may be showing too). */
  from: 'app' | 'hub'
  version: string
  /** The version running now. */
  current: string
  notes?: string
  /** How many chats restarting would stop, or true for some. */
  stops: number | boolean
}

/**
 * The update waiting: the app's, or else the hub's. Undefined if there's none, it's gone, or the app wouldn't say.
 */
export async function pendingUpdate(): Promise<Update | undefined> {
  if (app) {
    try {
      const info = await app.updateInfo?.()
      if (info) return { from: 'app', version: info.version, current: info.current, notes: info.notes ?? undefined, stops: info.busy }
      // An app from before updateInfo: it asks about the chats itself.
      const version = app.updateInfo ? undefined : await app.updateReady()
      if (version) return { from: 'app', version, current: '', stops: false }
    } catch (err) {
      console.error('Asking the app about its update failed:', err)
    }
  }
  const hub = hubUpdate()
  const current = config()?.version
  if (!hub || !current) return undefined
  return { from: 'hub', ...hub, current, stops: machines().find((m) => m.id === LOCAL)?.running ?? 0 }
}

/** Whether there's anything to check for updates: the app, or a hub that updates itself. */
export const canCheckForUpdates = () => Boolean(app?.checkForUpdate || config()?.updates)

/**
 * Settings' Check for Updates: has the app and the hub, whichever update themselves, look now, and gives the update
 * waiting, if there is one. Throws only if a check failed and there's none.
 */
export async function checkForUpdates(): Promise<Update | undefined> {
  const checks: Promise<unknown>[] = []
  if (app?.checkForUpdate) checks.push(app.checkForUpdate().then((version) => version && setUpdateReady(version)))
  if (config()?.updates) {
    checks.push(
      api.checkForUpdate().then(({ pending }) => {
        if (!pending) return
        setUpdateReady(pending.version)
        setHubUpdate(pending)
      }),
    )
  }
  const failed = (await Promise.allSettled(checks)).find((r) => r.status === 'rejected')
  const update = await pendingUpdate()
  if (!update && failed) throw failed.reason
  return update
}

/**
 * Restarts into the update, once the dialog has said which chats it would stop: the app's own way, or the hub's.
 * Every tab loads the new page once the hub's back (src/stores/config.ts).
 */
export async function restartToUpdate(update: Update): Promise<void> {
  if (update.from === 'app') return app?.restartToUpdate(true)
  await api.restartToUpdate()
}

// ── Moving the window ──

/**
 * The window has no title bar, so the page's own bars stand in for it: pane title bars (.bar) and whatever's marked
 * `data-drag-window`, from any spot in them that isn't a control, and the canvas around the panes, marked
 * `data-drag-canvas`, from itself only, as the panes and menus over it are inside it too.
 */
const DRAG = '.bar, [data-drag-window]'
const NOT_DRAG = 'button, a, input, textarea, select, label, [contenteditable="true"], [role], [draggable="true"], .xterm'

// ── The traffic lights: in the sidebar's bar, which moves with the theme's frame (its margin around the panes) ──

/** Whether the traffic lights are in the sidebar's bar: in the app, except in full screen, where macOS hides them. */
const [trafficLights, setTrafficLights] = createSignal(!!app)
export { trafficLights }
if (app) {
  let told = false
  app.onFullScreen?.((on) => {
    told = true
    setTrafficLights(!on)
  })
  // It may be in full screen already, if the page reloaded. A change since asking is newer than the answer.
  void app.isFullScreen?.().then((on) => on && !told && setTrafficLights(false))
}

if (app) {
  /** Says where the bar is, once it's there; true when it was. */
  const place = () => {
    const bar = document.querySelector('[data-pane="sidebar"] .bar')?.getBoundingClientRect()
    if (bar?.height) app.placeTrafficLights(bar.left, bar.top + bar.height / 2)
    return !!bar?.height
  }
  // As soon as the sidebar's drawn, which can be after the page loads,
  const appears = new MutationObserver(() => place() && appears.disconnect())
  appears.observe(document, { childList: true, subtree: true })
  // and again after the frame changes and the page has laid out with it.
  new MutationObserver(() => requestAnimationFrame(place)).observe(document.documentElement, { attributeFilter: ['data-frame'] })
}

if (app) {
  addEventListener('mousedown', (e) => {
    const target = e.target
    if (e.button !== 0 || !(target instanceof Element) || target.closest(NOT_DRAG)) return
    if (!target.closest(DRAG) && !target.hasAttribute('data-drag-canvas')) return
    e.preventDefault()
    if (e.detail === 2) app.toggleZoom()
    else app.startDrag()
  })
}
