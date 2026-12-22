import { Show, createSignal } from 'solid-js'
import { api } from '../api.ts'
import { FolderPicker } from './FolderPicker.tsx'
import { Button, Dialog, DialogTitle } from './ui.tsx'

/**
 * Moves a chat to another folder on its runner, e.g. one started in the wrong
 * place. Nothing on disk moves: it carries on there, and Claude is told.
 */
export function MoveChatDialog(props: { sessionId: string; machine: string; cwd: string; onClose: () => void }) {
  const [cwd, setCwd] = createSignal(props.cwd)
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string>()

  const move = async () => {
    setBusy(true)
    setError()
    try {
      await api.moveChat(props.sessionId, cwd())
      props.onClose()
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }

  return (
    <Dialog label="Move chat" onClose={props.onClose} size="sm:h-auto sm:max-h-[90vh] sm:max-w-xl">
      <DialogTitle title="Move to another folder" onClose={props.onClose} />
      <div class="min-h-0 flex-1 overflow-y-auto px-4 pb-4">
        <FolderPicker existing machine={props.machine} selected={cwd()} worktree={false} onPick={(dir) => setCwd(dir)} />
      </div>
      <div class="flex items-center gap-2 border-t border-line px-4 py-3">
        <p class="min-w-0 flex-1 text-xs text-fg-3">
          <Show when={error()} fallback="Files aren't moved. Claude is told where the chat is now.">
            <span class="text-danger">{error()}</span>
          </Show>
        </p>
        <Button onClick={props.onClose}>Cancel</Button>
        <Button primary disabled={busy() || cwd() === props.cwd} onClick={move}>
          {busy() ? 'Moving…' : 'Move'}
        </Button>
      </div>
    </Dialog>
  )
}
