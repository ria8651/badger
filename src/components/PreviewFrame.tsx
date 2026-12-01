import { Show, createEffect, createSignal, on, onCleanup, untrack } from 'solid-js'
import { app, type FrameFailure } from '../app.ts'
import type { PreviewView } from '../layout.ts'
import { LOCAL, machineName } from '../machines.ts'
import { previewUrl } from '../previews.ts'
import { Button } from './ui.tsx'

/** What the bridge in a preview's page tells the frame around it when it goes somewhere (see server/bridge-page.js). */
const MOVED = 'badger:preview-location'

/**
 * A port's preview in a frame. It's on an origin of its own, so the page
 * can't reach Badger, but the bridge in it says where it's gone, so a reload
 * comes back there. Another machine's port is at its own localhost, without
 * the bridge, so it only shows in a browser on that machine, and reloads
 * start again from where it was opened.
 *
 * In the app, WebKit leaves a frame that can't load blank, so the app says
 * why (app/src/frames.rs) and this shows it instead.
 */
export function PreviewFrame(props: {
  view: PreviewView
  machine: string
  onMove: (path: string) => void
  onReady: (focus: () => void) => void
  class?: string
}) {
  const url = () => previewUrl(props.view.id, props.view.path, props.machine)
  return (
    <Show
      when={url()}
      fallback={
        <p class={`${props.class} flex items-center justify-center p-6 text-center text-ui text-fg-3`}>
          Previews need Badger on a host name, not an IP address: each port gets its own subdomain.
        </p>
      }
    >
      {(src) => {
        let frame!: HTMLIFrameElement
        const [failure, setFailure] = createSignal<FrameFailure>()
        const load = () => {
          setFailure()
          frame.src = untrack(src)
        }
        // Setting src again reloads even when it's unchanged, which is what nav is for. The page
        // going somewhere changes src too, but it's already there.
        createEffect(on(() => props.view.nav, load))
        const moved = (e: MessageEvent) => {
          if (e.source !== frame.contentWindow || e.data?.type !== MOVED || typeof e.data.path !== 'string') return
          if (e.origin !== new URL(src()).origin) return
          // A page loaded after all, e.g. one the failed page's server came back with.
          setFailure()
          if (e.data.path.startsWith('/')) props.onMove(e.data.path)
        }
        addEventListener('message', moved)
        onCleanup(() => removeEventListener('message', moved))
        // Each port is an origin of its own, so a failure there is this preview's.
        const stop = app?.onFrameFailed?.((f) => originOf(f.url) === originOf(src()) && setFailure(f))
        onCleanup(() => stop?.())
        props.onReady(() => frame.focus())
        return (
          <div class={`${props.class} flex flex-col`}>
            <Show when={props.machine !== LOCAL}>
              <p class="shrink-0 truncate px-3 py-1 text-meta text-fg-3" title={src()}>
                Served on {machineName(props.machine)}: opens at localhost there
              </p>
            </Show>
            <div class="relative min-h-0 flex-1">
              <iframe
                ref={frame}
                title={props.view.name ?? `Port ${props.view.id}`}
                allow="clipboard-write; fullscreen"
                class="block size-full border-0 bg-white"
              />
              <Show when={failure()}>
                {(f) => (
                  <div class="absolute inset-0 flex flex-col items-center justify-center gap-2 overflow-auto bg-bg p-6 text-center">
                    <p class="text-ui font-medium text-fg">Couldn't load this page</p>
                    <p class="max-w-md text-ui text-fg-2">{f().message}</p>
                    <p class="max-w-md break-all text-meta text-fg-3">
                      {f().url} ({f().domain} {f().code})
                    </p>
                    <Button class="mt-2" onClick={load}>
                      Try again
                    </Button>
                  </div>
                )}
              </Show>
            </div>
          </div>
        )
      }}
    </Show>
  )
}

const originOf = (url: string) => {
  try {
    return new URL(url).origin
  } catch {
    return undefined
  }
}
