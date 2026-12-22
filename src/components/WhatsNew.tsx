import { Show, createResource, createSignal } from 'solid-js'
import { CircleCheck, Loader2, TriangleAlert } from '../icons'
import { canCheckForUpdates, checkForUpdates, pendingUpdate, restartToUpdate, setUpdateShown } from '../app.ts'
import { config } from '../stores/config.ts'
import { releases, since, type Release } from '../changelog.ts'
import { Markdown } from './Markdown.tsx'
import { Button, Dialog, DialogTitle, Loading, Notice } from './ui.tsx'

/** How long Restart stays waiting for the restart, before it can be clicked again. */
const RESTART_WAIT_MS = 15 * 1000

/** Releases' notes, newest first, as the changelog has them: each under its version and date. */
function ReleaseNotes(props: { releases: Release[] }) {
  const text = () => props.releases.map((r) => `## ${r.version ?? 'Unreleased'}${r.date ? ` — ${r.date}` : ''}\n\n${r.notes}`).join('\n\n')
  return <Markdown text={text()} />
}

/** Settings' history: every release's notes, as this Badger was built with them, under a button to look for a newer one. */
export function WhatsNew() {
  return (
    <div class="flex flex-col gap-6">
      <Show when={canCheckForUpdates()}>
        <CheckForUpdates />
      </Show>
      <ReleaseNotes releases={releases()} />
    </div>
  )
}

/** Looks for an update now: says it's up to date, or why it couldn't look, or shows the update found. */
function CheckForUpdates() {
  const [state, setState] = createSignal<{ checking: true } | { upToDate: true } | { ready: string } | { error: string }>()
  const check = async () => {
    setState({ checking: true })
    try {
      const update = await checkForUpdates()
      setState(update ? { ready: update.version } : { upToDate: true })
      if (update) setUpdateShown(true)
    } catch (err) {
      setState({ error: err instanceof Error ? err.message : String(err) })
    }
  }
  return (
    <div class="flex items-center gap-3 rounded-lg border border-line px-3 py-2.5">
      <p class="flex min-w-0 flex-1 items-center gap-1.5 text-ui text-fg-2">
        {(() => {
          const now = state()
          if (!now) return <>Badger {config()?.version}</>
          if ('checking' in now)
            return (
              <>
                <Loader2 class="size-3.5 shrink-0 animate-spin text-fg-3" />
                Checking…
              </>
            )
          if ('upToDate' in now)
            return (
              <>
                <CircleCheck class="size-3.5 shrink-0 text-fg-3" />
                You’re up to date.
              </>
            )
          if ('ready' in now)
            return (
              <>
                Badger {now.ready} is ready.
                <button type="button" class="text-fg underline underline-offset-2 hover:text-fg-2" onClick={() => setUpdateShown(true)}>
                  See what’s new
                </button>
              </>
            )
          return <span class="text-danger">Couldn’t check: {now.error}</span>
        })()}
      </p>
      <Button disabled={Boolean(state() && 'checking' in state()!)} onClick={check}>
        Check for Updates
      </Button>
    </div>
  )
}

/**
 * The update waiting: what's new in it since this version, and a button to restart into it, saying first which chats
 * that would stop.
 */
export function UpdateDialog(props: { onClose: () => void }) {
  const [update, { mutate }] = createResource(pendingUpdate)
  const [restarting, setRestarting] = createSignal(false)
  const [error, setError] = createSignal<string>()
  const notes = () => {
    const u = update()
    return u?.notes && u.current ? since(u.notes, u.current) : []
  }

  const restart = async () => {
    setRestarting(true)
    setError()
    try {
      // Asked again, as chats may have started since it opened: if they'd stop now and it didn't say, it says first.
      const now = await pendingUpdate()
      if (!now || (now.stops && !update()?.stops)) {
        mutate(now)
        setRestarting(false)
        return
      }
      await restartToUpdate(now)
      // The app quits, or the hub goes, and the page with it; if neither has a little later, it can be tried again.
      setTimeout(() => setRestarting(false), RESTART_WAIT_MS)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setRestarting(false)
    }
  }

  return (
    <Dialog label="Update" onClose={props.onClose} size="sm:h-auto sm:max-h-[min(42rem,90vh)] sm:max-w-xl">
      <DialogTitle title={update() ? `Badger ${update()!.version} is ready` : 'Update'} onClose={props.onClose} />
      <div class="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-6">
        <Show when={!update.loading} fallback={<Loading class="py-8" />}>
          <Show when={update()} fallback={<p class="text-ui text-fg-3">There’s no update waiting.</p>}>
            <Show when={notes().length} fallback={<p class="text-ui text-fg-3">This update didn’t come with notes.</p>}>
              <ReleaseNotes releases={notes()} />
            </Show>
          </Show>
        </Show>
      </div>
      <Show when={update()}>
        {(u) => (
          <div class="flex flex-col gap-3 border-t border-line px-4 py-3">
            <Show when={u().stops}>
              <Notice icon={TriangleAlert}>
                {u().stops === 1 ? 'A chat' : typeof u().stops === 'number' ? `${u().stops} chats` : 'Chats'} running here will stop. You can
                carry on with them once Badger’s back.
              </Notice>
            </Show>
            <div class="flex items-center gap-2">
              <p class="min-w-0 flex-1 text-xs text-fg-3">
                <Show when={error()}>
                  <span class="text-danger">Couldn’t restart: {error()}</span>
                </Show>
              </p>
              <Button onClick={props.onClose}>Later</Button>
              <Button primary disabled={restarting()} onClick={restart}>
                {restarting() ? 'Restarting…' : 'Restart'}
              </Button>
            </div>
          </div>
        )}
      </Show>
    </Dialog>
  )
}
