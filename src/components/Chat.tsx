import { For, Show, createEffect, createMemo, createSignal, on, onCleanup, onMount, untrack, type Accessor, type JSX } from 'solid-js'
import { FolderX, MonitorOff, Pencil, ScrollText, WifiOff, X } from '../icons'
import { NO_ATTACHMENTS, type DraftAttachments, type PermissionMode, type QueuedMessage, type SendingMessage, type StartAt } from '../../shared/protocol.ts'
import { api, connected } from '../api.ts'
import { cardWorktreeName, isScratch, worktreeOf } from '../folders.ts'
import { diffView, filesView, mac, openFile, openFiles, openTerminal, openView, planView, setFileMode, setFilesMode, viewKey, viewShown, wide } from '../layout.ts'
import { OpenFile, expandHome, useOpenFile } from '../fileLinks.ts'
import { FileBrowser } from './FileBrowser.tsx'
import { FileView, openingMode } from './FileView.tsx'
import { Files } from './Files.tsx'
import { QuoteSelection } from './QuoteSelection.tsx'
import { anchorOf } from './ReplyComments.tsx'
import { openSideChat, sideChatsOf, startSideChat } from '../btw.ts'
import { CommentsContext, createComments, inOrder, planAnchor } from '../comments.ts'
import { LOCAL, isOnline, isRemoved, knownName, machineName, onMachine } from '../machines.ts'
import { lastModel, modelChoices, modelName, modelValue, models, setLastModel, type ModelChoice } from '../models.ts'
import { navigate } from '../router.tsx'
import { createStickyScroll } from '../stickyScroll.ts'
import { cardOf } from '../stores/cards.ts'
import { lookUp, sessionById, sessionsLoaded } from '../stores/sessions.ts'
import { inWs, knownRoot, terminals, workspaceOf, type Ws } from '../terminals.ts'
import { defaultStart, rememberMachine } from '../drafts.ts'
import { Checking, ChildChats, createChat, createChildChats, type Chat as ChatHandle } from '../useChat.ts'
import { ChatHeader, createGitStatus } from './ChatHeader.tsx'
import { Composer, type ComposerControls } from './Composer.tsx'
import { FolderPicker } from './FolderPicker.tsx'
import { ForkDialog } from './ForkDialog.tsx'
import { NextStep, pendingNextStep } from './NextStep.tsx'
import { PermissionPrompt } from './PermissionPrompt.tsx'
import { PlanPane, latestPlan } from './Plan.tsx'
import { ReviewPage } from './Review.tsx'
import { showError } from './Popover.tsx'
import { TaskTray, trayItems, waitingOnTask } from './TaskTray.tsx'
import { reveal, revealed, toolLabel } from './ToolCard.tsx'
import { Transcript } from './Transcript.tsx'
import { AgentConversation, OpenNested, TaskPane, type Agent } from '../transcript/agents.tsx'
import { AttachmentPane, attachmentOf } from '../transcript/attachments.tsx'
import { BtwPane } from './Btw.tsx'
import { NONE, TranscriptIndex, createIndex } from '../transcript/context.ts'
import { buildView, within, type Index } from '../transcript/model.ts'
import { NestedPane } from './NestedPane.tsx'
import { UserMessage, WorktreeProgress, commentChip } from '../transcript/items.tsx'
import { splitComments } from '../../shared/comments.ts'
import { splitUploads } from '../../shared/uploads.ts'
import { Workspace, type ChatPanes } from './Workspace.tsx'
import { Loading, Notice, PaneBar, Segmented, modalOpen, touch } from './ui.tsx'
import { FindBar } from './FindBar.tsx'
import { finder, setFinder } from '../transcript/find.ts'
import { scrollToRow } from '../transcript/segments.tsx'

export function Chat(props: {
  sessionId: string
  /** Called once, when the first message is sent. */
  onStart?: () => void
  /** The top bar on narrow screens, to go above the chat's header. */
  bar?: () => JSX.Element
  /**
   * Shown in a panel beside another chat, as a side chat is: no header, and no panels of its own. Only a chat that
   * isn't embedded offers runners, folders and worktrees to start in until its first message goes out.
   */
  embedded?: boolean
  /** Called once, with a way to put the cursor in its composer. */
  onReady?: (focus: () => void) => void
  /**
   * Shown as one of this chat's subagents, by the chat's own view, which has the chat's index and the subagent as a
   * chat of its own (see agentChat). Embedded: it's in a panel beside the chat.
   */
  host?: { chat: ChatHandle; index: Accessor<Index>; agent: Agent; id: string }
}) {
  const chat: ChatHandle = props.host?.chat ?? createChat(props.sessionId, () => (picking() ? start() : undefined))
  const state = chat.state
  /** The chat as the sidebar lists it, which may be a draft that hasn't started. */
  const listed = () => sessionById(props.sessionId)
  // An archived one isn't in the list unless it's on a card, so it's fetched.
  createEffect(() => sessionsLoaded() && lookUp(props.sessionId))
  /** Once it's started and listed, for the header's title, move, rename and archive. */
  const session = () => (listed()?.unstarted ? undefined : listed())
  let composer: ComposerControls | undefined

  const [started, setStarted] = createSignal(false)
  const [mode, setMode] = createSignal<PermissionMode>('auto')
  const [model, setModel] = createSignal(lastModel())
  createEffect(on(() => state.mode, setMode))
  createEffect(on(() => state.model, (m) => m && setModel(m)))
  const modelOptions = createMemo((): ModelChoice[] => {
    const options = modelChoices(models() ?? [])
    // One Claude Code no longer offers, e.g. an older model a transcript was written with.
    const current = modelValue(model(), models() ?? [])
    return options.some((o) => o.value === current) ? options : [...options, { value: current, label: modelName(current), older: true }]
  })
  const changeMode = (next: PermissionMode) => {
    setMode(next)
    chat.setMode(next)
  }
  const changeModel = (next: string) => {
    setModel(next)
    setLastModel(next)
    chat.setModel(next)
  }

  /** Not heard of running anywhere yet, so it runs where it's picked to. One in the list has started, even before its transcript is here. */
  const unstarted = (): boolean => !props.embedded && !state.cwd && !session()
  /** And not sent from here, so where it runs is still being picked. */
  const picking = (): boolean => unstarted() && !started()
  /**
   * Where it will run while it hasn't started: as kept with its draft, or the defaults for a new chat. Not those
   * before its draft is here, since it may have its own.
   */
  const start = (): StartAt | undefined => state.draft.start ?? (state.loaded && unstarted() ? defaultStart(props.sessionId) : undefined)
  const pickStart = (at: StartAt) => {
    rememberMachine(at.machine)
    chat.startAt(at)
  }
  /** The card this chat is on. A worktree it starts in is named after the card; otherwise Claude names it. */
  const card = () => cardOf(props.sessionId)
  const worktreeName = () => card() && cardWorktreeName(card()!)
  // Offered before the first message, for a repo checkout that isn't already a worktree.
  const canWorktree = () => !started() && !state.cwd && !session() && !!cwd() && !isScratch(cwd()) && !worktreeOf(cwd())
  const inWorktree = () => !!start()?.worktree
  /** Where it will run, picked or not. A draft is listed where it will, which serves until its own is here. */
  const willStart = () => (unstarted() ? (start() ?? listed()) : undefined)
  const cwd = () => state.cwd ?? session()?.cwd ?? willStart()?.cwd
  /**
   * A chat stays on the machine it started on; one that hasn't started goes where it was picked. Until the
   * server says which, a chat started elsewhere is taken to be on the hub's, but not one just sent from here.
   */
  const machine = () => state.machine ?? (state.cwd && !started() ? LOCAL : (session()?.machine ?? willStart()?.machine ?? LOCAL))
  // Its runner isn't connected, so it can be read but can't run. A memo, since the machine list changes
  // whenever any machine's chats start or stop.
  const offline = createMemo(() => !isOnline(machine()))
  /** Offline as far as the hub knows. While the hub itself can't be reached, what's typed still queues up for it. */
  const stranded = () => offline() && connected()
  // Holds the last one while a new folder's is looked up, so moving into a worktree doesn't drop the terminals button for a moment.
  const ws = createMemo<Ws | undefined>(
    (last) => {
      const dir = cwd()
      const m = machine()
      // Not asked while the machine's offline, and asked again once it's back; one the hub knows still does.
      const root = dir && (offline() ? knownRoot(m, dir) : workspaceOf(m, dir)())
      return root ? { machine: m, root } : dir && last?.machine === m ? last : undefined
    },
    undefined,
    { equals: (a, b) => a?.machine === b?.machine && a?.root === b?.root },
  )
  /** Running, and not just waiting on Claude Code to make its worktree. */
  const working = () => state.running && !state.makingWorktree
  const where = () => (isScratch(cwd()) ? 'No folder' : (cwd() ?? ''))

  // Shared by the transcript and the task tray, so both read the chat's messages once.
  const index = props.host?.index ?? createIndex(() => state.messages, () => props.sessionId)
  // A subagent's own tasks show in its conversation, and the chat's with the chat.
  const tasks = createMemo(() => (props.host ? [] : trayItems(index(), state.running, state.background, cwd())))
  // A subagent's panel shows none of the chat's child chats, so it needn't follow them a second time.
  const children = props.host ? { state: () => undefined, prompts: () => [] } : createChildChats(state)

  // Not before the first message: until then it's the new chat's folder picker, read from the top.
  const sticky = createStickyScroll(
    `chat:${untrack(() => props.sessionId)}${untrack(() => (props.host ? `:${props.host.id}` : ''))}`,
    () => state.messages.length > 0,
  )
  let content!: HTMLDivElement
  let bottom!: HTMLDivElement
  let scroller!: HTMLDivElement
  let pane!: HTMLDivElement
  onMount(() => {
    // On a phone, focusing would put the keyboard over the chat you came to read.
    if (!touch.matches) composer?.focus()
    sticky.follow(content, bottom, scroller)
    props.onReady?.(() => composer?.focus())
  })
  // Back where it was left, once there's a transcript to scroll; one left at the bottom just stays stuck there.
  let restored = false
  createEffect(() => {
    // A review chat's conversation can't be scrolled while the review is showing in its place.
    if (restored || !state.loaded || !state.messages.length || reviewing()) return
    restored = true
    requestAnimationFrame(() => sticky.restore(content))
  })

  /** Where tasks, plans and attachments open beside the chat. An embedded chat has nowhere: they stay in it. */
  const beside = () => (props.embedded ? undefined : ws())

  /**
   * Opens a file beside the chat. Embedded, e.g. a side chat in its parent's panel, it has no panel of its own: its
   * files open where its parent's do, or, with no parent opening them, its paths aren't links. Its commands run
   * where its parent's do too, so only while it's in the same folder: the parent's would be the wrong place.
   */
  const outer = useOpenFile()
  const run = (command: string) => {
    const w = beside()
    const dir = cwd()
    if (w && dir) void openTerminal(w, props.sessionId, dir, undefined, command).catch((e: Error) => showError("Couldn't open a terminal", e.message))
  }
  /** Shows a terminal: in its tab beside the chat if it's in this workspace, else on its own page. */
  const terminal = (id: string) => {
    const w = beside()
    const t = terminals().find((t) => t.id === id)
    if (w && t && inWs(t, w)) openView(w, { kind: 'terminal', id })
    else navigate({ kind: 'terminal', id })
  }
  const files = props.embedded
    ? outer && {
        cwd: outer.cwd,
        open: outer.open,
        terminal: outer.terminal,
        get run() {
          return cwd() === outer.cwd() ? outer.run : undefined
        },
      }
    : {
        cwd: () => cwd(),
        open: (path: string, line?: number) => {
          const w = beside()
          if (!w) return
          // Opening it is asking for the file, so a tab showing its diff switches back.
          void expandHome(path, machine()).then((path) => openFile(w, { kind: 'file', session: props.sessionId, path, line, mode: openingMode(path, line) }))
        },
        terminal,
        // Read where it's used, so a chat with nowhere to run one yet gets no Run buttons until it has.
        get run() {
          return beside() && cwd() ? run : undefined
        },
      }

  /**
   * Comments on what Claude wrote, kept with the draft until the next message. A subagent's chat, shown from its
   * parent's, has no draft of its own to keep them.
   */
  const comments = props.host
    ? undefined
    : createComments({
        session: props.sessionId,
        loaded: () => state.loaded,
        // A question goes to a side chat, forked from this one, so it knows what it's about; not from a side chat.
        canAsk: () => !props.embedded && !!ws() && state.messages.length > 0,
        ask: (question) =>
          startSideChat(ws()!, props.sessionId, { text: question, mode: mode(), model: model() }).catch((err: Error) => {
            showError("Couldn't start a side chat", err.message)
            throw err
          }),
        open: (id) => {
          const w = ws()
          if (w) openSideChat(w, props.sessionId, id)
        },
        list: () => state.draft.attachments.comments ?? [],
        change: (f) => chat.editDraft({ attachments: { ...state.draft.attachments, comments: f(state.draft.attachments.comments ?? []) } }),
        show: (c) => {
          const on = c.on
          const w = beside()
          if (on.kind === 'file') return files?.open(on.path, on.from)
          if (on.kind === 'diff') return w && openView(w, diffView(props.sessionId))
          const anchor = on.kind === 'reply' ? on.reply : planAnchor(on.request)
          // Drawn first if it's in a part of a long chat that isn't yet.
          reveal(anchor)
          requestAnimationFrame(() => {
            revealed()
            const el = document.querySelector(`[data-comments-on="${CSS.escape(anchor)}"]`)
            if (el) {
              sticky.unpin()
              scrollToRow(el, 'center')
            } else if (on.kind === 'plan' && w) openView(w, planView(props.sessionId))
          })
        },
      })

  /** Scroll to a tool call, opening it and whatever it's folded into. */
  const jump = (toolUseId: string) => {
    reveal(toolUseId)
    sticky.unpin()
    requestAnimationFrame(() => {
      const el = content.querySelector(`[data-id="${CSS.escape(toolUseId)}"]`)
      if (el) scrollToRow(el, 'start')
      revealed()
    })
  }

  /** Finding text in the conversation; while it's open, how to put the cursor back in its bar. */
  const findToken = {}
  const searching = () => finder() === findToken
  const setSearching = (on: boolean) => (on ? setFinder(findToken) : searching() && setFinder(undefined))
  onCleanup(() => setSearching(false))
  let focusFind: (() => void) | undefined
  /** What a search looks in: the conversation as drawn, built only while there's a search. */
  const findItems = createMemo(() => (searching() ? buildView(index().groups.get('') ?? NONE, false) : { items: [], promptIds: new Map() }))
  const closeFind = () => {
    setSearching(false)
    if (!touch.matches) composer?.focus()
  }
  // Cmd+F (Ctrl+F elsewhere) finds in the chat the cursor's in, or the page's own chat when it's in none; anywhere else,
  // e.g. a terminal or a file, it's theirs. A subagent shown as a chat, and a review in place of the chat, have none.
  const onFindKey = (e: KeyboardEvent) => {
    if (e.key.toLowerCase() !== 'f' || !(mac ? e.metaKey : e.ctrlKey) || e.shiftKey || e.altKey || modalOpen()) return
    if (props.host || reviewing() || !state.messages.length || !pane.offsetParent) return
    const active = document.activeElement
    const free = !active || active === document.body
    if (!(free ? !props.embedded : active.closest('[data-chat]') === pane)) return
    e.preventDefault()
    if (searching()) focusFind?.()
    else setSearching(true)
  }
  window.addEventListener('keydown', onFindKey)
  onCleanup(() => window.removeEventListener('keydown', onFindKey))

  /** Open a subagent or background task in a panel beside the chat. */
  const openTask = (toolUseId: string) => {
    const w = beside()
    if (w) openView(w, { kind: 'task', session: props.sessionId, id: toolUseId })
    else jump(toolUseId)
  }
  /** What's waiting on the user here: the chat's prompts, or a subagent's, from its own work. */
  const prompts = () => (props.host ? state.permissions.filter((p) => !!p.toolUseId && within(index(), p.toolUseId, props.host!.id)) : state.permissions)
  /** The plan waiting on the user, if Claude has proposed one. */
  const planPrompt = () => state.permissions.find((p) => p.toolName === 'ExitPlanMode')
  const openPlan = () => {
    const w = beside()
    if (w) openView(w, planView(props.sessionId))
  }
  /** Open a paste or context sent with a prompt in a panel beside the chat. */
  const openAttachment = (prompt: string, part: string) => {
    const w = beside()
    if (w) openView(w, { kind: 'attachment', session: props.sessionId, prompt, part })
  }
  const planShown = () => !!beside() && viewShown(beside()!, props.sessionId, viewKey(planView(props.sessionId)))
  // A plan arriving while the chat is open gets room beside it, on screens wide enough. Ones
  // already waiting when the chat opened don't, so closing the panel and coming back keeps it closed.
  let known: Set<string> | undefined
  createEffect(() => {
    if (!state.loaded) return
    const ids = state.permissions.filter((p) => p.toolName === 'ExitPlanMode').map((p) => p.requestId)
    const fresh = known ? ids.filter((id) => !known!.has(id)) : []
    known = new Set(ids)
    if (fresh.length && wide()) untrack(openPlan)
  })

  /** Whether a call started a nested chat, a subagent or a child chat, which open beside the chat as chats. */
  const isNested = (id: string) => !!state.children[id] || ['Agent', 'Task'].includes(index().uses.get(id)?.name ?? '')
  const panes: ChatPanes = {
    label: (id) => {
      const t = tasks().find((t) => t.toolUseId === id)
      const use = index().uses.get(id)
      return t?.description || String(use?.input.description ?? '') || (use && toolLabel(use.name)) || t?.label || 'Task'
    },
    live: (id) => (state.children[id] ? !!children.state(state.children[id])?.running : tasks().find((t) => t.toolUseId === id)?.status === 'running'),
    render: (id, onReady) => (
      <Show
        when={isNested(id)}
        fallback={<TaskPane id={id} index={index} bashOutput={state.bashOutput} running={state.running} cwd={cwd()} onShowInChat={() => jump(id)} onReady={onReady} />}
      >
        <ChildChats.Provider value={children.state}>
          <NestedPane
            sessionId={props.sessionId}
            id={id}
            chat={chat}
            index={index}
            child={state.children[id]}
            bashOutput={state.bashOutput}
            running={state.running}
            cwd={cwd()}
            onShowInChat={() => jump(id)}
            onReady={onReady}
          />
        </ChildChats.Provider>
      </Show>
    ),
    planWaiting: () => !!planPrompt(),
    hasPlan: () => !!planPrompt() || !!latestPlan(index()),
    renderPlan: (onReady) => (
      <PlanPane sessionId={props.sessionId} permission={planPrompt()} past={latestPlan(index())} onReady={onReady} />
    ),
    attachment: (v) => attachmentOf(index(), v.prompt, v.part),
    renderAttachment: (v, onReady) => <AttachmentPane index={index} prompt={v.prompt} part={v.part} onReady={onReady} />,
    btwLive: () => sideChatsOf(props.sessionId).some((s) => s.running),
    renderBtw: (onReady) => <BtwPane parent={props.sessionId} onNew={() => askAside('')} onReady={onReady} />,
    // As the header's button has it: a review chat's changes are its own page, and a scratch folder, or any outside git, has none.
    hasDiff: () => !isReview() && !!cwd() && !isScratch(cwd()) && !!git.status(),
    renderDiff: (onReady) => <div class="flex size-full flex-col">{reviewPage(false, { onReady })}</div>,
    renderFiles: (view, onReady) => (
      <Files
        sessionId={props.sessionId}
        cwd={cwd()}
        machine={machine()}
        mode={view().mode ?? 'all'}
        onMode={(mode) => ws() && setFilesMode(ws()!, view(), mode)}
        canDiff={panes.hasDiff()}
        running={state.running}
        onOpen={(path, diff) =>
          ws() && openFile(ws()!, { kind: 'file', session: props.sessionId, path, mode: diff ? 'diff' : openingMode(path) }, viewKey(view()))
        }
        onFullDiff={isReview() || isScratch(cwd()) ? undefined : () => ws() && openView(ws()!, diffView(props.sessionId), viewKey(view()))}
        onReady={onReady}
      />
    ),
    renderFile: (view, onReady) => (
      <div class="flex size-full flex-col">
        <FileView
          path={view().path}
          line={view().line}
          nav={view().nav}
          mode={view().mode ?? 'file'}
          onMode={(mode) => ws() && setFileMode(ws()!, view(), mode)}
          machine={machine()}
          cwd={cwd()}
          running={state.running}
          onReady={onReady}
          onQuote={
            state.gone || stranded()
              ? undefined
              : (markdown: string) => {
                  // A review chat's composer is with its conversation, so that's where the quote is shown going.
                  setShowConversation(true)
                  composer?.insert(markdown)
                }
          }
          onOpen={(path) => ws() && openFile(ws()!, { kind: 'file', session: props.sessionId, path, mode: openingMode(path) })}
          renderDiff={(only, lead) => reviewPage(false, { lead, only, whole: true })}
        />
      </div>
    ),
  }

  /** Forks a side chat (/btw) in the panel beside this one, asking it `question` if there is one. */
  const askAside = (question: string, attachments: DraftAttachments = NO_ATTACHMENTS, uploads: string[] = [], onFail = () => {}) => {
    const fail = (why: string) => (onFail(), showError("Couldn't start a side chat", why))
    const w = ws()
    if (!w) return fail('This chat has no folder to open it beside yet.')
    if (!state.messages.length) return fail('There’s nothing in this chat to ask about yet.')
    const first = question ? { text: question, ...attachments, uploads, mode: mode(), model: model() } : {}
    void startSideChat(w, props.sessionId, first).catch((err: Error) => fail(err.message))
  }

  // Read again each time a turn ends too, since that's when commits happen.
  const git = createGitStatus(
    () => (cwd() && !isScratch(cwd()) ? { dir: cwd()!, machine: machine() } : undefined),
    () => !state.loaded || offline(),
  )
  createEffect(on(() => state.running, (running) => !running && void git.refresh(), { defer: true }))

  /** `uploads`: the ids of the draft's that go with it. */
  const send = (text: string, attachments: DraftAttachments = NO_ATTACHMENTS, uploads: string[] = []) => {
    if (state.gone || stranded()) return
    // Comments go with it, but for those on a plan still waiting, which go with its answer. A command can't come
    // after them, which would make it text, so with one they all wait for the next message.
    const { comments: all = [], ...attached } = attachments
    const command = /^\/\S/.test(text)
    // Its own plans waiting, and those of chats it started, which are answered from here.
    const waiting = new Set(
      [...state.permissions, ...children.prompts().map((c) => c.permission)].filter((p) => p.toolName === 'ExitPlanMode').map((p) => p.requestId),
    )
    const kept = all.filter((c) => command || (c.on.kind === 'plan' && waiting.has(c.on.request)))
    const going = inOrder(
      all.filter((c) => !kept.includes(c)),
      state.messages,
    )
    // After it's sent, which empties the draft on the server: what's kept back, and any made since, stay in it.
    const keep = () => {
      const now = state.draft.attachments.comments ?? []
      const left = [...kept, ...now.filter((c) => !all.some((a) => a.id === c.id))]
      if (left.length !== now.length || left.some((c, i) => c !== now[i])) chat.editDraft({ attachments: { ...state.draft.attachments, comments: left } })
    }
    // A side chat's own /btw is just a message: side chats don't have side chats.
    if (!props.embedded && /^\/btw(\s|$)/.test(text)) {
      const question = text.slice(4).trim()
      // What's attached goes with a question, and otherwise stays for the next message. Comments always do. The hub
      // takes the files itself, and gives them back if it can't send them.
      chat.editDraft({ text: '', attachments: { ...(question ? NO_ATTACHMENTS : attached), comments: kept.length ? kept : undefined } })
      return askAside(question, attached, uploads, () => {
        if (!state.draft.text) chat.editDraft({ text, attachments: { ...state.draft.attachments, ...attached } })
      })
    }
    // Nothing to send once the comments waiting for a plan's answer are kept back.
    if (!text.trim() && !going.length && !attached.pastes.length && !attached.images.length && !uploads.length) return keep()
    chat.send({
      text,
      ...attached,
      uploads: uploads.length ? uploads : undefined,
      comments: going.length ? going : undefined,
      cwd: cwd(),
      machine: machine(),
      mode: mode(),
      model: model(),
      worktree: inWorktree() && canWorktree() ? (worktreeName() ?? '') : undefined,
    })
    keep()
    if (!started()) {
      setStarted(true)
      props.onStart?.()
    }
    sticky.pin()
  }

  // A card's new chat sends the card with its first message, so it's shown as attached until then.
  const pendingCard = () => (card() && state.loaded && state.messages.length === 0 ? { card: card()! } : undefined)
  const unqueue = (id: string, edit = false) => {
    // Saved first so the server puts the message ahead of what's typed, and the composer takes the result.
    if (edit) composer?.flush()
    chat.unqueue(id, edit)
    if (edit) composer?.focus()
  }

  /** A diff review chat shows the review in place of the conversation, until you switch. */
  const isReview = () => !props.host && !!session()?.review
  const [showConversation, setShowConversation] = createSignal(false)
  const reviewing = () => isReview() && !showConversation()
  const startReview = () =>
    void api.startReview({ cwd: cwd()!, machine: machine(), from: props.sessionId, card: card()?.id }).then(
      ({ sessionId }) => openChat(sessionId),
      (err: Error) => showError("Couldn't start a guided review", err.message),
    )
  /**
   * The checkout's changed files in a panel beside the chat, each opening its diff, with all of them on one page a
   * click on; a guided review is a step on from there.
   */
  const openDiff = () => {
    const w = beside()
    if (w) openFiles(w, filesView(props.sessionId, 'changes'))
    else startReview()
  }
  /** This chat's changes: its own page if it's a review chat, else its diff, whose comments and questions come here. */
  const reviewPage = (
    guided: boolean,
    opts: { onReady?: (focus: () => void) => void; lead?: JSX.Element; underHeader?: boolean; only?: string; whole?: boolean } = {},
  ) => (
    <ChildChats.Provider value={children.state}>
      <Checking.Provider value={(id) => state.checking.includes(id)}>
        <ReviewPage
          sessionId={props.sessionId}
          guided={guided}
          cwd={cwd()}
          machine={machine()}
          index={index}
          running={state.running}
          onSend={state.gone || stranded() ? undefined : (text, comments) => send(text, comments ? { ...NO_ATTACHMENTS, comments: state.draft.attachments.comments } : NO_ATTACHMENTS)}
          onGuide={guided ? undefined : startReview}
          onReady={opts.onReady}
          lead={opts.lead}
          underHeader={opts.underHeader}
          only={opts.only}
          whole={opts.whole}
        />
      </Checking.Provider>
    </ChildChats.Provider>
  )

  /** A review chat's two ways of being seen. */
  const reviewTabs = () => (
    <Segmented
      value={showConversation() ? 'conversation' : 'review'}
      onChange={(v) => setShowConversation(v === 'conversation')}
      options={[
        { value: 'review', label: 'Guided review' },
        {
          value: 'conversation',
          label: (
            <>
              Conversation
              <Show when={working()}>
                <span class="size-1.5 animate-pulse rounded-full bg-accent" />
              </Show>
            </>
          ),
        },
      ]}
    />
  )

  /** The end of the turn being forked from, while picking where the fork goes. */
  const [forking, setForking] = createSignal<string>()
  /** Picking where this chat's folder went, once it's gone. */
  const [finding, setFinding] = createSignal(false)
  const openChat = (id: string) => navigate({ kind: 'chat', id })

  const body = (
    // Links to files in what it shows open them beside it.
    <OpenFile.Provider value={files}>
    <CommentsContext.Provider value={comments}>
    <div ref={pane} data-chat class="flex h-full min-w-0 flex-1 flex-col">
      {/* One header on narrow screens: the page's bar above the chat's own row, divided only below. */}
      <Show when={!props.embedded}>
        <div class={`md:contents ${cwd() ? '' : 'border-b border-line'}`}>{props.bar?.()}</div>
      </Show>
      <Show when={cwd() && !props.embedded}>
        <ChatHeader
          sessionId={props.sessionId}
          session={session()}
          cwd={cwd()}
          machine={machine()}
          ws={ws()}
          git={git.status()}
          fetching={git.fetching()}
          updating={git.updating()}
          firstRead={git.firstRead()}
          onRefresh={git.refresh}
          onDiff={isReview() || !cwd() || isScratch(cwd()) ? undefined : openDiff}
          onReview={isReview() || !cwd() || isScratch(cwd()) ? undefined : startReview}
          onAsk={picking() ? undefined : (prompt) => send(prompt)}
          joined={isReview()}
        />
      </Show>
      <Show when={isReview() && !props.embedded}>
        {/* On the review, the first thing in its toolbar; on the conversation, a row of their own. */}
        <Show when={!reviewing()}>
          <PaneBar underHeader>{reviewTabs()}</PaneBar>
        </Show>
        <Show when={reviewing()}>
          {reviewPage(true, { lead: reviewTabs(), underHeader: true })}
          {/* Claude asking for something can't wait for you to switch to the conversation. */}
          <Show when={state.permissions.length || state.error}>
            <div class="flex shrink-0 flex-col gap-2 border-t border-line p-3">
              <For each={state.permissions}>{(p) => <PermissionPrompt sessionId={props.sessionId} permission={p} cwd={cwd()} from={p.agent} />}</For>
              <Show when={state.error}>
                <Notice tone="danger">
                  <span class="flex-1">{state.error}</span>
                  <button onClick={chat.clearError} class="opacity-70 hover:opacity-100">Dismiss</button>
                </Notice>
              </Show>
            </div>
          </Show>
        </Show>
      </Show>
      {/* The transcript scrolls; the composer's below it, not in it, so scrolling never moves it. A size container, so
          prompts above the composer can fit this pane rather than the window. */}
      <div class={`relative flex min-h-0 flex-1 flex-col [container-type:size] ${reviewing() && !props.embedded ? 'hidden' : ''}`}>
      <Show when={searching()}>
        <FindBar
          content={content}
          scroller={scroller}
          items={findItems}
          index={index}
          onReady={(focus) => (focusFind = focus)}
          onJump={sticky.unpin}
          onClose={closeFind}
        />
      </Show>
      <div
        ref={(el) => {
          scroller = el
          sticky.ref(el)
        }}
        onScroll={sticky.onScroll}
        onWheel={sticky.onWheel}
        // A gutter each side keeps its column over the composer's, which has no scrollbar beside it.
        class="min-h-0 flex-1 overflow-y-auto [overflow-anchor:none] [scrollbar-gutter:stable_both-edges]"
      >
        {/* The same column as the composer's. Its padding leaves room for your messages and the composer to hang out
            by their own padding, so the text in them lines up with Claude's. */}
        <div class="mx-auto flex min-h-full max-w-[50rem] flex-col px-6 md:px-9">
          <div ref={content} class="relative flex-1 py-8">
            <QuoteSelection
              within={() => content}
              onQuote={(text) => composer?.quote(text)}
              onComment={
                comments &&
                ((quote, on, range) => {
                  const anchor = anchorOf(on, range)
                  if (anchor) comments.setDraft({ on: anchor, quote })
                })
              }
            />
            <Show when={state.loaded} fallback={<Loading class="pt-[22vh]" />}>
              <Show
                when={state.messages.length}
                fallback={
                  <Show
                    when={picking()}
                    fallback={
                      <div class="pt-[22vh] text-center">
                        <p class="text-base text-fg-2">What are we working on?</p>
                        <p class="mt-1.5 font-mono text-xs text-fg-3">
                          {where()}
                          <Show when={onMachine(machine())}>{(name) => <span class="font-sans"> on {name()}</span>}</Show>
                        </p>
                      </div>
                    }
                  >
                    <div class="pt-[10vh] text-center">
                      <p class="text-base text-fg-2">What are we working on?</p>
                      <FolderPicker
                        machine={machine()}
                        selected={cwd()}
                        worktree={inWorktree() && canWorktree()}
                        worktreeName={worktreeName()}
                        onPick={(dir, worktree, picked) => {
                          pickStart({ machine: picked, cwd: dir, worktree })
                        }}
                      />
                    </div>
                  </Show>
                }
              >
                <OpenNested.Provider value={() => (beside() ? openTask : undefined)}>
                  <ChildChats.Provider value={children.state}>
                    <Checking.Provider value={(id) => state.checking.includes(id)}>
                      <Show
                        when={props.host}
                        fallback={
                          <Transcript
                            sessionId={props.sessionId}
                            index={index}
                            messages={state.messages}
                            partial={state.partial}
                            bashOutput={state.bashOutput}
                            running={working()}
                            working={working() && prompts().length === 0 && children.prompts().length === 0}
                            cwd={cwd()}
                            children={state.children}
                            onFork={setForking}
                            onOpenAttachment={beside() ? openAttachment : undefined}
                            compacting={state.compacting}
                            onLogin={() => {
                              const w = ws()
                              const dir = cwd()
                              if (w && dir) void openTerminal(w, props.sessionId, dir, undefined, 'claude auth login').catch((e: Error) => showError("Couldn't open a terminal", e.message))
                            }}
                            onRetry={(retry) =>
                              void api.fork(props.sessionId, { at: retry.at, draft: retry.text }).then(
                                ({ sessionId }) => openChat(sessionId),
                                (err: Error) => showError("Couldn't fork the chat", err.message),
                              )
                            }
                          />
                        }
                      >
                        {(host) => (
                          <TranscriptIndex.Provider value={index}>
                            <AgentConversation agent={host().agent} bashOutput={state.bashOutput} cwd={cwd()} />
                          </TranscriptIndex.Provider>
                        )}
                      </Show>
                    </Checking.Provider>
                  </ChildChats.Provider>
                </OpenNested.Provider>
                <Show when={forking()}>
                  {(at) => (
                    <ForkDialog
                      sessionId={props.sessionId}
                      at={at()}
                      machine={machine()}
                      cwd={cwd()}
                      onForked={(id) => {
                        setForking()
                        openChat(id)
                      }}
                      onClose={() => setForking()}
                    />
                  )}
                </Show>
                <Show when={state.makingWorktree}>
                  <WorktreeProgress name={worktreeName()} steps={state.worktreeSteps} />
                </Show>
                {/* Made when the last turn went unread a while, for coming back to it; it goes once the chat's working again. */}
                <Show when={!props.host && !working() && session()?.recap}>
                  {(recap) => (
                    <div class="mt-4 flex gap-2 text-ui text-fg-3" title="Where this chat had got to, written when you'd been away a while">
                      <ScrollText class="mt-0.5 size-3.5 shrink-0" />
                      <span>{recap()}</span>
                    </div>
                  )}
                </Show>
              </Show>
            </Show>
          </div>
        </div>
      </div>

        <div class="mx-auto w-full max-w-[50rem] shrink-0 px-6 md:px-9">
          {/* As wide as the column, padding included, so the transcript fades out above it even where the composer hangs
              into the padding. It leaves room for that fade even when full, and prompts give way first. */}
          <div
            ref={bottom}
            class="relative flex max-h-[calc(100cqh-2rem)] flex-col -mx-6 bg-bg px-6 pb-5 md:-mx-9 md:px-9 before:pointer-events-none before:absolute before:inset-x-0 before:-top-8 before:h-8 before:bg-linear-to-t before:from-bg"
          >
            {/* Laid out like the transcript's own messages, since that's where they're headed. */}
            <For each={state.sending}>{(m) => <Sending message={m} />}</For>
            <For each={state.queued}>{(m) => <Queued message={m} onEdit={() => unqueue(m.id, true)} onRemove={() => unqueue(m.id)} />}</For>
            {/* Everything here hangs out as far as the composer, so prompts and notices read as part of it, not the transcript. */}
            <div class="-mx-[calc(1rem+1px)] flex min-h-0 flex-col gap-2">
              <For each={prompts()}>
                {(p) => (
                  <PermissionPrompt
                    sessionId={props.sessionId}
                    permission={p}
                    cwd={cwd()}
                    from={p.agent}
                    onOpenPlan={beside() ? openPlan : undefined}
                    planShown={planShown()}
                  />
                )}
              </For>
              <For each={props.host ? [] : children.prompts()}>
                {({ child, tool, permission }) => (
                  <PermissionPrompt sessionId={child.id} permission={permission} cwd={child.state.cwd} from={toolLabel(tool) || 'Another chat'} />
                )}
              </For>
              <Show when={!props.host && !working() && !prompts().length && pendingNextStep(index())}>
                {(item) => <NextStep item={item()} onReply={(text) => send(text)} />}
              </Show>
              <Show when={tasks().length}>
                <TaskTray sessionId={props.sessionId} items={tasks} onOpen={openTask} />
              </Show>
              <Show when={state.error}>
                <Notice tone="danger">
                  <span class="flex-1">{state.error}</span>
                  <button onClick={chat.clearError} class="opacity-70 hover:opacity-100">Dismiss</button>
                </Notice>
              </Show>
              <Show when={state.loaded && !connected()}>
                <Notice icon={WifiOff}>
                  <span class="flex-1">Can’t reach the server. Retrying… What you send goes out once it’s back.</span>
                </Notice>
              </Show>
              {/* A folder on a machine that's offline can't be looked at, so it's only gone once the machine's back. */}
              <Show when={state.gone && !offline()}>
                <Notice icon={FolderX}>
                  <span class="flex-1">
                    This chat's folder is gone or can't be opened, so it can't take messages. <span class="text-fg-3 break-all">{cwd()}</span>
                  </span>
                  <button onClick={() => setFinding(true)} class="shrink-0 opacity-70 hover:opacity-100" title="If it was moved or renamed, show where it is now">
                    Find it
                  </button>
                </Notice>
              </Show>
              {/* Its other chats there come along too; this one's snapshot comes again once its transcript says where. */}
              <Show when={finding() && cwd()}>
                {(from) => (
                  <FileBrowser
                    mode="folder"
                    title="Where is this chat's folder now?"
                    pickLabel="It's here"
                    machine={machine()}
                    onClose={() => setFinding(false)}
                    onPickFolder={async (to) => {
                      // Kept open to say so, rather than closing on a chat that's still gone.
                      if (!(await api.moveFolder(from(), to, machine())).chats) throw new Error(`No chats ran in ${from()}, so none were pointed here`)
                    }}
                  />
                )}
              </Show>
              <Show when={state.loaded && stranded()}>
                <Notice icon={MonitorOff}>
                  <span class="flex-1">
                    <Show
                      when={isRemoved(machine())}
                      fallback={
                        picking()
                          ? `${machineName(machine())} is offline. Pick another runner above, or wait for it to come back.`
                          : `${machineName(machine())} is offline. This chat runs there, so it can't take messages until it's back.`
                      }
                    >
                      {knownName(machine()) ?? 'The runner this chat was on'} was removed.{' '}
                      {picking() ? 'Pick another runner above to start this chat.' : 'This chat ran there, so it can only be read now.'}
                    </Show>
                  </span>
                </Notice>
              </Show>
              {/* A subagent is only read here: messages to it go through its chat's Claude. */}
              <Show when={!props.host}>
                <Composer
                  ref={(c) => (composer = c)}
                  above={() => bottom}
                  chat={chat}
                  machine={machine()}
                  cwd={cwd()}
                  disabled={state.gone || stranded()}
                  working={working()}
                  mode={mode()}
                  onMode={changeMode}
                  model={models()?.length ? modelValue(model(), models()!) : undefined}
                  models={modelOptions()}
                  onModel={changeModel}
                  pendingCard={pendingCard()}
                  canBackground={() => state.running && waitingOnTask(index())}
                  onSubmit={send}
                />
              </Show>
            </div>
          </div>
        </div>
      </div>
    </div>
    </CommentsContext.Provider>
    </OpenFile.Provider>
  )
  if (props.embedded) return body
  return (
    // The panels beside it are drawn by the workspace, outside the body: links in them open files beside it too, and
    // what's in them can be commented on.
    <OpenFile.Provider value={files}>
    <CommentsContext.Provider value={comments}>
      <Workspace
        ws={ws()}
        cwd={cwd()}
        sessionId={props.sessionId}
        panes={panes}
        onFocusChat={() => composer?.focus()}
        onOpenPage={(id) => navigate({ kind: 'terminal', id })}
        bar={props.bar}
      >
        {body}
      </Workspace>
    </CommentsContext.Provider>
    </OpenFile.Provider>
  )
}

/** A message waiting on its files, or an earlier one's, to get to the chat's machine. */
function Sending(props: { message: SendingMessage }) {
  const shown = createMemo(() => splitComments(props.message.text))
  return (
    <UserMessage
      text={shown().text}
      pastes={props.message.pastes}
      images={props.message.images}
      uploads={props.message.uploads}
      context={shown().comments.map(commentChip)}
      class="mb-2"
      maxHeight="6lh"
    >
      <span class="ml-2 animate-pulse text-xs text-fg-3">{props.message.uploads.length ? 'Sending files…' : 'Waiting for files…'}</span>
    </UserMessage>
  )
}

/** A message waiting for Claude's next break: your message as it'll appear, with ways to take it back. */
function Queued(props: { message: QueuedMessage; onEdit: () => void; onRemove: () => void }) {
  /** The comments and files that went with it as chips, as the transcript shows them. */
  const shown = createMemo(() => {
    const { text, uploads } = splitUploads(props.message.text)
    return { ...splitComments(text), uploads }
  })
  const button = 'grid size-7 shrink-0 place-items-center rounded-md text-fg-3 transition-colors hover:bg-surface hover:text-fg-2 pointer-coarse:size-9'
  return (
    // Clamped shorter than in the transcript so a long one doesn't push the chat out of view above the composer.
    <UserMessage
      text={shown().text}
      pastes={props.message.pastes}
      images={props.message.images}
      uploads={shown().uploads}
      context={shown().comments.map(commentChip)}
      class="mb-2"
      maxHeight="6lh"
    >
      <button type="button" onClick={props.onEdit} title="Edit" class={button}>
        <Pencil class="size-3.5" />
      </button>
      <button type="button" onClick={props.onRemove} title="Remove" class={button}>
        <X class="size-3.5" />
      </button>
    </UserMessage>
  )
}

