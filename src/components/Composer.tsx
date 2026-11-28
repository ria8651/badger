import { For, Show, createEffect, createSignal, on, onCleanup, type JSX } from 'solid-js'
import { ArrowUp, ChevronDown, ListChevronsDownUp, ListChevronsUpDown, Paperclip, SlidersHorizontal, Square, Zap } from '../icons'
import { isLongPaste } from '../../shared/pastes.ts'
import { IMAGE_EXTENSIONS, NO_ATTACHMENTS, type Card, type DraftAttachments, type PermissionMode } from '../../shared/protocol.ts'
import { api } from '../api.ts'
import { uploadFile, uploadingIn } from '../uploads.ts'
import { quickActions } from '../actions.ts'
import { isScratch } from '../folders.ts'
import { readImage } from '../images.ts'
import type { ModelChoice } from '../models.ts'
import { detail, toggleDetail } from '../prefs.ts'
import { useComments } from '../comments.ts'
import type { Chat } from '../useChat.ts'
import { Attachments } from './Attachments.tsx'
import { FileBrowser } from './FileBrowser.tsx'
import { PromptInput, type PromptInputControls } from './PromptInput.tsx'
import { showError } from './Popover.tsx'
import { openSettings } from './Settings.tsx'
import { ContextMeter } from './Usage.tsx'
import { IconButton, Menu, Select, createDismiss, type Option } from './ui.tsx'

export const MODES: Option<PermissionMode>[] = [
  { value: 'default', label: 'Ask before edits', description: 'Claude asks before changing files or running commands.' },
  { value: 'acceptEdits', label: 'Accept edits', description: 'File edits go through; commands still ask.' },
  { value: 'auto', label: 'Auto', description: 'A classifier approves safe actions and asks about the rest.' },
  { value: 'plan', label: 'Plan', description: 'Read and propose only. Nothing changes until you approve.' },
  { value: 'bypassPermissions', label: 'Bypass permissions', description: 'Never asks. Anything can run.', tone: 'danger' },
]

/** A quick action's prompt, short enough to sit under its label. */
const clip = (prompt: string) => (prompt.length > 120 ? `${prompt.slice(0, 120).trimEnd()}…` : prompt)

/** What a chat's view can ask of its composer. */
export interface ComposerControls {
  focus: () => void
  /** Saves what's typed now rather than after the pause in typing. */
  flush: () => void
  /** Adds this to the end of what's typed as a Markdown quote, with the cursor after it. */
  quote: (text: string) => void
  /** Adds this Markdown to the end of what's typed as it is, e.g. code quoted from a file, with the cursor after it. */
  insert: (markdown: string) => void
}

/**
 * Where a message is written: text, pasted and dropped images and files, big pastes and files from the server, with the
 * mode and model beside it. What's typed is saved as a draft on the server after a pause in typing, and someone
 * else's edit to the draft never overwrites what's typed here and not yet saved.
 */
export function Composer(props: {
  chat: Chat
  machine: string
  cwd?: string
  /** It can't take messages: its folder is gone, or its runner offline. */
  disabled: boolean
  /** Claude is working, so a message queues and Escape or the button stops it. */
  working: boolean
  mode: PermissionMode
  onMode: (mode: PermissionMode) => void
  /** Unset until Claude Code has listed its models. */
  model?: string
  models: ModelChoice[]
  onModel: (model: string) => void
  /** A card going out with the first message, shown as attached until then. */
  pendingCard?: { card: Card }
  /** Whether something's running that Ctrl+B can leave to the background. */
  canBackground: () => boolean
  /** `uploads`: the ids of the draft's that go with it. */
  onSubmit: (text: string, attachments: DraftAttachments, uploads?: string[]) => void
  ref?: (controls: ComposerControls) => void
  /** What's stacked above the composer, prompts and queued messages, which its completions cover while open. */
  above?: () => HTMLElement | undefined
}) {
  const state = props.chat.state
  const [text, setText] = createSignal(state.draft.text)
  const attached = () => state.draft.attachments
  /** Changes what's attached, saved at once, unlike typing: attachments change rarely and can be big. */
  const attach = (change: (a: DraftAttachments) => DraftAttachments) => props.chat.editDraft({ attachments: change(attached()) })
  const pastes = () => attached().pastes
  const images = () => attached().images
  const uploads = () => state.draft.uploads
  /** Files not all on the hub yet, which sending waits for. */
  const uploading = () => uploadingIn(props.chat.sessionId)
  /** Comments on what Claude wrote, which go with the message. */
  const comments = () => attached().comments ?? []
  const commenting = useComments()
  const hasInput = () => !!text().trim() || pastes().length > 0 || images().length > 0 || uploads().length > 0 || uploading().length > 0 || comments().length > 0
  /** The guess just sent, until the server drops it: a second Enter before then mustn't send it again. */
  const [sent, setSent] = createSignal<string>()
  // Once it's gone, the same words guessed again later are a new guess.
  createEffect(on(() => state.suggestion, (guess) => guess || setSent(undefined)))
  /**
   * Claude Code's guess at what's next: shown in the empty composer, and sent as it is if nothing's typed.
   * Only while it's truly empty, as that's when it shows: a space or a newline hides it.
   */
  const suggestion = () => {
    const guess = state.suggestion
    if (!guess || guess === sent() || props.disabled || props.working) return undefined
    return text() === '' && !pastes().length && !images().length && !uploads().length && !uploading().length && !comments().length ? guess : undefined
  }
  let root!: HTMLDivElement
  let prompt: PromptInputControls | undefined
  let picker!: HTMLInputElement

  let saveTimer: ReturnType<typeof setTimeout> | undefined
  let unsaved = false
  const flush = () => {
    clearTimeout(saveTimer)
    if (!unsaved) return
    unsaved = false
    props.chat.editDraft({ text: text() })
  }
  const edit = (value: string) => {
    setText(value)
    unsaved = true
    clearTimeout(saveTimer)
    saveTimer = setTimeout(flush, 300)
  }
  /** Replaces what's typed, as if typed: it's saved after the pause. */
  const replace = (value: string, focus = false) => {
    edit(value)
    prompt?.setText(value, focus)
  }
  // The draft as saved, here or by another tab; what's typed here and not yet saved stays.
  createEffect(
    on(
      () => state.draft.text,
      (draft) => {
        if (unsaved) return
        setText(draft)
        prompt?.setText(draft)
      },
    ),
  )
  addEventListener('pagehide', flush)
  onCleanup(() => {
    flush()
    removeEventListener('pagehide', flush)
  })
  const insert = (block: string) => {
    const before = text().trimEnd()
    replace(`${before ? `${before}\n\n` : ''}${block}\n\n`, true)
  }
  const quote = (quoted: string) =>
    insert(
      quoted
        .trim()
        .replace(/\n{3,}/g, '\n\n')
        .split('\n')
        .map((line) => (line.trim() ? `> ${line}` : '>'))
        .join('\n'),
    )
  props.ref?.({ focus: () => prompt?.focus(), flush, quote, insert })

  const submit = () => {
    const guess = suggestion()
    if (guess) {
      setSent(guess)
      return props.onSubmit(guess, NO_ATTACHMENTS)
    }
    if (!hasInput() || uploading().length) return
    const files = uploads().map((u) => u.id)
    const message = text().trim()
    const attachments = attached()
    clearTimeout(saveTimer)
    unsaved = false
    setText('')
    prompt?.setText('')
    // Cleared before it's sent, so what sending keeps back for later, e.g. comments on a plan still waiting, stays.
    props.chat.clearDraft()
    props.onSubmit(message, attachments, files)
  }

  const pickAction = (action: string) => {
    if (props.disabled) return
    if (hasInput()) insert(action)
    else props.onSubmit(action, NO_ATTACHMENTS)
  }

  /** Attaches files, and says whether there were any: images go in the message, for Claude to see; anything else is uploaded, for it to read. */
  const addFiles = (files: Iterable<File>) => {
    const found = [...files]
    const { chat } = props
    for (const f of found) {
      void readImage(f).then((image) => {
        if (image) return attach((a) => ({ ...a, images: [...a.images, image] }))
        // So a chat that hasn't started keeps where it will run with it, as with what's typed.
        chat.editDraft({})
        return uploadFile(chat.sessionId, f).catch((e: Error) => showError(`Couldn't attach ${f.name}`, e.message, root))
      })
    }
    return found.length > 0
  }
  /**
   * Files picked on the server: images go in as images, so Claude sees them straight away; the rest
   * go in the message as @-mention chips, relative to the chat's folder, for Claude to read.
   */
  const attachFiles = (paths: string[]) => {
    const isImage = (path: string) => Object.values(IMAGE_EXTENSIONS).flat().some((ext) => path.toLowerCase().endsWith(ext))
    for (const path of paths.filter(isImage)) {
      const name = path.split('/').pop()!
      api
        .fileBlob(path, props.machine)
        .then((blob) => addFiles([new File([blob], name, { type: blob.type })]))
        .catch((e: Error) => showError(`Couldn't attach ${name}`, e.message, root))
    }
    const dir = props.cwd && !isScratch(props.cwd) ? `${props.cwd}/` : undefined
    prompt?.mention(paths.filter((path) => !isImage(path)).map((path) => (dir && path.startsWith(dir) ? path.slice(dir.length) : path)))
  }

  const [dragging, setDragging] = createSignal(false)
  const [browsing, setBrowsing] = createSignal(false)
  /** The panel a narrow composer keeps its mode, model and the rest in. */
  const [more, setMore] = createSignal(false)
  let moreButton!: HTMLButtonElement
  let morePanel: HTMLDivElement | undefined
  createDismiss(more, () => [morePanel, moreButton], () => setMore(false), { escape: true })

  return (
    <div
      ref={root}
      inert={props.disabled}
      class={`@container relative border shadow-(--shadow-card) transition-colors rounded-composer focus-within:border-fg-3 ${dragging() ? 'border-fg-3' : 'border-edge'} ${props.disabled ? 'opacity-50' : ''}`}
      onDragOver={(e) => {
        if (!e.dataTransfer?.types.includes('Files')) return
        e.preventDefault()
        setDragging(true)
      }}
      onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node) && setDragging(false)}
      onDrop={(e) => {
        setDragging(false)
        if (!e.dataTransfer?.files.length) return
        e.preventDefault()
        addFiles(e.dataTransfer.files)
        prompt?.focus()
      }}
    >
      <Show when={more()}>
        <ComposerPanel
          ref={(el) => (morePanel = el)}
          mode={props.mode}
          onMode={props.onMode}
          model={props.model}
          models={props.models}
          onModel={props.onModel}
          onClose={() => setMore(false)}
        />
      </Show>
      <Show when={pastes().length || images().length || uploads().length || uploading().length || comments().length || props.pendingCard}>
        <Attachments
          pastes={pastes()}
          images={images()}
          uploads={uploads()}
          uploading={uploading()}
          onRemoveUpload={(id) => void api.removeUpload(props.chat.sessionId, id).catch((e: Error) => showError("Couldn't remove it", e.message, root))}
          comments={comments()}
          onShowComment={commenting?.show}
          onRemoveComment={(id) => attach((a) => ({ ...a, comments: a.comments?.filter((c) => c.id !== id) }))}
          card={props.pendingCard}
          onRemovePaste={(i) => attach((a) => ({ ...a, pastes: a.pastes.filter((_, j) => j !== i) }))}
          onRemoveImage={(i) => attach((a) => ({ ...a, images: a.images.filter((_, j) => j !== i) }))}
          class="px-3 pt-3"
        />
      </Show>
      <PromptInput
        ref={(c) => (prompt = c)}
        initial={text()}
        machine={props.machine}
        cwd={props.cwd}
        noFiles={!props.cwd || isScratch(props.cwd)}
        above={props.above}
        disabled={props.disabled}
        placeholder={comments().length ? 'Anything to add to your comments? Optional' : (suggestion() ?? (state.running ? 'Queue a message' : 'Message Claude'))}
        onInput={edit}
        onSubmit={submit}
        onPaste={(e) => {
          // Files and big pastes become attachments, so the composer stays editable.
          // Office apps copy text with a picture of it too; the text is what's wanted then. Other files come with
          // their names as text.
          const pasted = e.clipboardData?.getData('text/plain')
          const files = [...(e.clipboardData?.files ?? [])]
          if (!pasted || files.some((f) => !f.type.startsWith('image/'))) return addFiles(files)
          if (!isLongPaste(pasted)) return false
          attach((a) => ({ ...a, pastes: [...a.pastes, pasted] }))
          return true
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && props.working) return (props.chat.interrupt(), true)
          // Each subagent and command has its own button; this sends every one at once.
          if (e.key === 'b' && e.ctrlKey && !e.metaKey && props.canBackground()) return (props.chat.background(), true)
          // Tab takes the guess in to edit before sending.
          const guess = suggestion()
          if (e.key === 'Tab' && !e.shiftKey && guess) return (replace(guess, true), true)
          return false
        }}
        class="max-h-[calc(10lh+0.875rem)] min-h-[calc(2lh+0.875rem)] overflow-y-auto px-4 pt-3.5 text-message leading-relaxed pointer-coarse:text-base"
      />
      {/* A narrow composer keeps attaching and sending in the bar and puts the rest in a panel; wide ones show it all.
          Measured on the composer, not the screen, so the sidebar squeezing it counts too. */}
      <div class="flex flex-wrap items-center gap-x-2 gap-y-1 px-2 pb-2">
        <div class="hidden items-center gap-2 @md:flex">
          <Select value={props.mode} options={MODES} onChange={props.onMode} title="Permission mode" />
          <Show when={props.model}>{(model) => <ModelSelect value={model()} options={props.models} onChange={props.onModel} />}</Show>
        </div>
        <button
          type="button"
          onClick={() => setBrowsing(true)}
          title="Attach files"
          class="flex h-7 items-center rounded-button-md px-2 text-fg-3 transition-colors hover:bg-surface hover:text-fg-2 pointer-coarse:h-9"
        >
          <Paperclip class="size-3.5" />
        </button>
        <Menu
          items={[...quickActions().map((a) => ({ label: a.label, description: clip(a.prompt) })), { label: 'Edit quick actions…' }]}
          // Sent as if typed, so one picked while Claude works queues; with something already in the composer it's added
          // to what's there instead, to go with it. The last item, after every prompt, is the way to Settings.
          onPick={(i) => (i < quickActions().length ? pickAction(quickActions()[i].prompt) : openSettings('quick-actions'))}
          placement="top"
          title="Quick actions"
          triggerClass={(open) =>
            `flex h-7 items-center rounded-button-md px-2 transition-colors hover:bg-surface hover:text-fg-2 pointer-coarse:h-9 ${open ? 'bg-surface text-fg-2' : 'text-fg-3'}`
          }
          trigger={() => <Zap class="size-3.5" />}
        />
        <Show when={browsing()}>
          <FileBrowser
            mode="files"
            title="Attach files"
            machine={props.machine}
            start={props.cwd && !isScratch(props.cwd) ? props.cwd : undefined}
            onClose={() => {
              setBrowsing(false)
              prompt?.focus()
            }}
            onUpload={() => picker.click()}
            onPickFiles={attachFiles}
          />
        </Show>
        <input
          ref={picker}
          type="file"
          multiple
          class="hidden"
          onChange={(e) => {
            addFiles(e.currentTarget.files ?? [])
            e.currentTarget.value = ''
            prompt?.focus()
          }}
        />
        <div class="hidden items-center gap-2 @md:flex">
          <button
            type="button"
            onClick={toggleDetail}
            title={detail() === 'full' ? 'Show results only' : 'Show all work'}
            class="flex h-7 items-center rounded-button-md px-2 text-fg-3 transition-colors hover:bg-surface hover:text-fg-2 pointer-coarse:h-9"
          >
            {/* Shows what a click does, like play/pause: fold the work away or expand it. */}
            <Show when={detail() === 'full'} fallback={<ListChevronsUpDown class="size-3.5" />}>
              <ListChevronsDownUp class="size-3.5" />
            </Show>
          </button>
        </div>
        <button
          ref={moreButton}
          type="button"
          onClick={() => setMore((o) => !o)}
          title="Mode, model and more"
          aria-expanded={more()}
          class={`flex h-7 items-center rounded-button-md px-2 transition-colors hover:bg-surface hover:text-fg-2 pointer-coarse:h-9 @md:hidden ${
            props.mode === 'bypassPermissions' ? 'text-danger' : more() ? 'bg-surface text-fg-2' : 'text-fg-3'
          }`}
        >
          <SlidersHorizontal class="size-3.5" />
        </button>
        <div class="ml-auto flex items-center gap-2">
          <Show when={state.context}>{(u) => <ContextMeter usage={u()} />}</Show>
          {/* One slot: stop while running with nothing typed, otherwise send. */}
          <Show
            when={props.working && !hasInput()}
            fallback={
              <IconButton
                onClick={submit}
                disabled={(!hasInput() && !suggestion()) || uploading().length > 0}
                title={uploading().length ? 'Waiting for files to upload' : suggestion() ? 'Send the suggestion (Enter)' : 'Send (Enter)'}
              >
                <ArrowUp class="size-4" />
              </IconButton>
            }
          >
            <IconButton onClick={props.chat.interrupt} title="Stop (Esc)">
              <Square class="size-3 fill-current" />
            </IconButton>
          </Show>
        </div>
      </div>
    </div>
  )
}

/**
 * What a narrow composer's toolbar has no room for, in a panel above it as wide as the composer:
 * mode, model and how much work to show. Terminals and the chat's actions are in the header.
 */
function ComposerPanel(props: {
  ref: (el: HTMLDivElement) => void
  mode: PermissionMode
  onMode: (mode: PermissionMode) => void
  /** Unset until Claude Code has listed its models. */
  model?: string
  models: ModelChoice[]
  onModel: (model: string) => void
  onClose: () => void
}) {
  const pick = (f: () => void) => () => {
    f()
    props.onClose()
  }
  return (
    <div
      ref={props.ref}
      class="absolute inset-x-0 bottom-full z-10 mb-2 max-h-[70vh] origin-bottom animate-[pop-in_120ms_ease-out] overflow-y-auto rounded-composer border border-edge bg-bg p-1 pop shadow-(--shadow-pop)"
    >
      <PanelChoices label="Permission mode" options={MODES} value={props.mode} onPick={props.onMode} />
      <Show when={props.model}>
        {(model) => <PanelModels options={props.models} value={model()} onPick={props.onModel} />}
      </Show>
      <div class="mx-2.5 my-1 border-t border-line" />
      <PanelButton onClick={pick(toggleDetail)}>
        <Show when={detail() === 'full'} fallback={<ListChevronsUpDown class="size-4" />}>
          <ListChevronsDownUp class="size-4" />
        </Show>
        {detail() === 'full' ? 'Show results only' : 'Show all work'}
      </PanelButton>
    </div>
  )
}

/** One setting's options as chips, with what the current one means underneath. Picking one leaves the panel open. */
function PanelChoices<T extends string>(props: {
  label: string
  options: Option<T>[]
  value: T
  onPick: (value: T) => void
  /** After the last chip, e.g. one that shows more. */
  children?: JSX.Element
}) {
  const current = () => props.options.find((o) => o.value === props.value)
  return (
    <div class="px-2.5 pt-2.5 pb-2">
      <div class="pb-2 text-meta text-fg-3">{props.label}</div>
      <div class="flex flex-wrap gap-1.5">
        <For each={props.options}>
          {(o) => (
            <button
              type="button"
              onClick={() => props.onPick(o.value)}
              aria-pressed={o.value === props.value}
              class={`h-9 rounded-button-round border px-3 text-ui transition-colors ${
                o.value === props.value
                  ? o.tone === 'danger'
                    ? 'border-danger bg-danger/10 text-danger'
                    : 'border-fg-3 bg-surface text-fg'
                  : `border-edge hover:bg-surface ${o.tone === 'danger' ? 'text-danger' : 'text-fg-2 hover:text-fg'}`
              }`}
            >
              {o.label}
            </button>
          )}
        </For>
        {props.children}
      </div>
      <Show when={current()?.description}>
        <p class="mt-2 text-xs leading-snug text-fg-3">{current()!.description}</p>
      </Show>
    </div>
  )
}

function PanelButton(props: { onClick: () => void; children: JSX.Element }) {
  return (
    <button
      type="button"
      onClick={props.onClick}
      class="flex h-10 w-full items-center gap-3 rounded-composer-in-1 px-2.5 text-left text-ui text-fg-2 transition-colors hover:bg-surface hover:text-fg"
    >
      {props.children}
    </button>
  )
}

/**
 * The newest of each family and the one picked, then the other older ones once shown. The picked one stays put
 * when they're shown or hidden, so the toggle after it doesn't move.
 */
function shownModels(options: ModelChoice[], value: string, older: boolean) {
  const main = options.filter((o) => !o.older || o.value === value)
  const rest = options.filter((o) => o.older && o.value !== value)
  return { main, older: older ? rest : [], any: rest.length > 0 }
}

/** The toolbar's model menu, with older versions behind a row that shows them. */
function ModelSelect(props: { value: string; options: ModelChoice[]; onChange: (model: string) => void }) {
  const [older, setOlder] = createSignal(false)
  const items = () => {
    const { main, older: rest, any } = shownModels(props.options, props.value, older())
    const toggle = { value: '', label: 'Older models', expands: { open: older() } }
    return [...main, ...(any ? [toggle] : []), ...rest]
  }
  const current = () => props.options.find((o) => o.value === props.value)
  return (
    <Menu
      items={items().map((o) => ({ ...o, selected: o.value === props.value }))}
      onPick={(i) => {
        const o = items()[i]
        if ('expands' in o) setOlder((v) => !v)
        else props.onChange(o.value)
      }}
      title="Model"
      triggerClass={(open) =>
        `flex h-7 items-center gap-1 rounded-button-md px-2 text-xs transition-colors hover:bg-surface pointer-coarse:h-9 ${
          open ? 'bg-surface text-fg-2' : 'text-fg-3 hover:text-fg-2'
        }`
      }
      trigger={(open) => (
        <>
          {current()?.label}
          <ChevronDown class={`size-3 transition-transform ${open() ? 'rotate-180' : ''}`} />
        </>
      )}
    />
  )
}

/** The narrow composer's model chips, with older versions behind a chip that shows them. */
function PanelModels(props: { options: ModelChoice[]; value: string; onPick: (model: string) => void }) {
  const [older, setOlder] = createSignal(false)
  const shown = () => shownModels(props.options, props.value, older())
  return (
    <PanelChoices label="Model" options={[...shown().main, ...shown().older]} value={props.value} onPick={props.onPick}>
      <Show when={shown().any}>
        <button
          type="button"
          onClick={() => setOlder((v) => !v)}
          aria-expanded={older()}
          class="flex h-9 items-center gap-1 rounded-button-round px-3 text-ui text-fg-3 transition-colors hover:bg-surface hover:text-fg-2"
        >
          {older() ? 'Fewer' : 'Older models'}
          <ChevronDown class={`size-3.5 transition-transform ${older() ? 'rotate-180' : ''}`} />
        </button>
      </Show>
    </PanelChoices>
  )
}
