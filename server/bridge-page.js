// Runs in every page a preview serves (see server/bridge.ts). It connects
// back to Badger so Claude can look at and drive the page the user has open:
// run code in it, read its console, and render it to an image.
;(() => {
  // Only the preview's own top document: frames the page makes of its own origin are part of it.
  try {
    if (window.parent !== window && window.parent.location.origin === location.origin) return
  } catch {}
  if (window.__badgerBridge) return
  window.__badgerBridge = true

  const BRIDGE_FILE = '/__badger/bridge.js'
  const LOG_LIMIT = 500
  const MAX_TEXT = 60_000

  // ── Console ──

  const logs = []
  let logSeq = 0
  const record = (level, args) => {
    logs.push({ n: ++logSeq, at: Date.now(), level, text: args.map((a) => (typeof a === 'string' ? a : brief(a))).join(' ') })
    if (logs.length > LOG_LIMIT) logs.shift()
  }
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const original = console[level]
    console[level] = function (...args) {
      record(level, args)
      return original.apply(this, args)
    }
  }
  addEventListener(
    'error',
    (e) => {
      // A script, image or stylesheet that failed to load fires here too, on the element.
      if (e.target instanceof Element) record('error', [`Failed to load <${e.target.localName}> ${e.target.src || e.target.href || ''}`])
      else record('error', [e.error ?? e.message])
    },
    true,
  )
  addEventListener('unhandledrejection', (e) => record('error', ['Unhandled rejection:', e.reason]))

  // ── Values, as JSON Claude can read ──

  function plain(value, depth = 0, seen = new WeakSet()) {
    if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
    if (typeof value === 'number') return Number.isFinite(value) ? value : String(value)
    if (value === undefined) return '(undefined)'
    if (typeof value === 'bigint') return `${value}n`
    if (typeof value === 'symbol') return value.toString()
    if (typeof value === 'function') return `(function ${value.name || 'anonymous'})`
    if (value instanceof Element) return element(value)
    if (value instanceof Node) return value.textContent
    if (value instanceof Error) return value.stack || `${value.name}: ${value.message}`
    if (value instanceof Date) return value.toISOString()
    if (seen.has(value)) return '(circular)'
    if (depth > 6) return '(…)'
    seen.add(value)
    const list = Array.isArray(value) || value instanceof NodeList || value instanceof HTMLCollection || value instanceof Set
    if (list || value instanceof Map) {
      const items = [...(value instanceof Map ? value.entries() : value)]
      const out = items.slice(0, 200).map((v) => plain(v, depth + 1, seen))
      if (items.length > 200) out.push(`(${items.length - 200} more)`)
      return out
    }
    const out = {}
    let n = 0
    for (const key in value) {
      if (++n > 100) {
        out['…'] = 'more keys'
        break
      }
      try {
        out[key] = plain(value[key], depth + 1, seen)
      } catch (err) {
        out[key] = `(threw ${err})`
      }
    }
    return out
  }

  /** An element as its opening tag and text, which is usually how one is recognised. */
  function element(el) {
    const tag = el.outerHTML.slice(0, el.outerHTML.indexOf('>') + 1).slice(0, 300)
    const text = (el.innerText ?? el.textContent ?? '').trim().replace(/\s+/g, ' ')
    return text ? `${tag} ${text.length > 120 ? text.slice(0, 120) + '…' : text}` : tag
  }

  function brief(value) {
    try {
      const p = plain(value, 4)
      return typeof p === 'string' ? p : JSON.stringify(p)
    } catch {
      return String(value)
    }
  }

  /** A result as text for Claude to read, and as data for a script; too big for either, it's cut to text. */
  function render(value) {
    if (value === undefined) return { text: '(no value)', data: null }
    const data = plain(value)
    const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2)
    if (text.length <= MAX_TEXT) return { text, data }
    const cut = `${text.slice(0, MAX_TEXT)}\n[cut: ${text.length} characters in all]`
    return { text: cut, data: cut }
  }

  // ── Helpers for code Claude runs ──

  const $ = (target, root = document) => (typeof target === 'string' ? root.querySelector(target) : target)
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)]
  const need = (target) => {
    const el = $(target)
    if (!el) throw new Error(`Nothing matches ${target}`)
    return el
  }
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

  /** Until test (a selector, or a function) finds something, or fails after timeout ms. */
  async function waitFor(test, timeout = 5000) {
    const end = Date.now() + timeout
    for (;;) {
      const found = typeof test === 'function' ? await test() : document.querySelector(test)
      if (found) return found
      if (Date.now() > end) throw new Error(`Timed out after ${timeout}ms waiting for ${typeof test === 'function' ? 'the condition' : test}`)
      await sleep(50)
    }
  }

  // ── Claude's cursor ──

  // So whoever's watching sees what Claude does: its cursor, tagged with its name, moves to what it acts on and
  // outlines it; a click presses and rings, typing spells out in the tag, keys show as keycaps. It's in the top layer,
  // above the page's dialogs and popovers, and in a shadow root, out of the page's styles. Screenshots leave it out.
  // With nobody watching, Claude doesn't wait for it.
  const CURSOR_ATTR = 'data-badger-cursor'
  const ACCENT = '#d97757'
  // A classic arrow, its tip at (2, 2).
  const ARROW =
    '<svg class="arrow" width="24" height="24" viewBox="0 0 24 24"><path d="M2 2v17.2l4.6-4.3 3.1 7 3.2-1.4-3.1-6.9h6.4z" fill="currentColor" stroke="#fff" stroke-width="1.5" stroke-linejoin="round"/></svg>'
  const CURSOR_CSS = `
    :host { all: initial !important; position: fixed !important; inset: 0 !important; width: 100vw !important; height: 100vh !important; margin: 0 !important; padding: 0 !important;
      border: 0 !important; background: none !important; overflow: visible !important; pointer-events: none !important; z-index: 2147483647 !important; }
    :host::backdrop { display: none !important; }
    * { box-sizing: border-box; }
    .cursor { position: absolute; left: 0; top: 0; color: ${ACCENT}; opacity: 0; transition: opacity 200ms; }
    .arrow { display: block; margin: -2px 0 0 -2px; transform-origin: 2px 2px; filter: drop-shadow(0 1px 1.5px rgb(0 0 0 / .35)); transition: transform 110ms ease-out; }
    .cursor.down .arrow { transform: scale(.8); }
    .tag { position: absolute; left: 14px; top: 20px; display: flex; align-items: center; gap: 3px; max-width: 280px; height: 22px; padding: 0 8px; border-radius: 11px;
      background: ${ACCENT}; color: #fff; font: 600 12px/22px -apple-system, BlinkMacSystemFont, system-ui, sans-serif; white-space: pre;
      box-shadow: 0 1px 3px rgb(0 0 0 / .25), inset 0 0 0 1px rgb(255 255 255 / .15); }
    .text { overflow: hidden; text-overflow: ellipsis; }
    .caret { flex: none; width: 1.5px; height: 13px; background: currentColor; animation: blink 1s steps(1) infinite; }
    @keyframes blink { 50% { opacity: 0; } }
    .key { flex: none; min-width: 18px; height: 16px; padding: 0 5px; border-radius: 4px; background: rgb(255 255 255 / .22); box-shadow: inset 0 -1px 0 rgb(0 0 0 / .18);
      font-size: 11px; line-height: 16px; text-align: center; }
    .ring { position: absolute; width: 44px; height: 44px; margin: -22px 0 0 -22px; border: 2px solid ${ACCENT}; border-radius: 50%; background: rgb(217 119 87 / .28); }
    .outline { position: absolute; left: 0; top: 0; border-radius: 9px; box-shadow: 0 0 0 1.5px ${ACCENT}, 0 0 0 4px rgb(217 119 87 / .18); opacity: 0; transition: opacity 250ms; }
  `
  const KEY_LABELS = {
    Enter: '↵ Enter', Escape: 'Esc', Tab: '⇥ Tab', Backspace: '⌫', Delete: 'Del', ' ': 'Space',
    ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Meta: '⌘', Shift: '⇧', Alt: '⌥', Control: '⌃',
  }
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')
  const watched = () => document.visibilityState === 'visible'
  let parts, tagTimer, hideTimer, outlineTimer
  let at = null

  function overlay() {
    if (parts?.host.isConnected) return parts
    // Its own tag, so the page's styles for divs don't reach it.
    const host = document.createElement('badger-cursor')
    host.setAttribute(CURSOR_ATTR, '')
    host.setAttribute('aria-hidden', 'true')
    host.popover = 'manual'
    const root = host.attachShadow({ mode: 'closed' })
    const sheet = new CSSStyleSheet()
    sheet.replaceSync(CURSOR_CSS)
    root.adoptedStyleSheets = [sheet]
    root.innerHTML = `<div class="outline"></div><div class="cursor">${ARROW}<div class="tag"></div></div>`
    document.documentElement.append(host)
    parts = { host, root, cursor: root.querySelector('.cursor'), tag: root.querySelector('.tag'), outline: root.querySelector('.outline') }
    nameTag()
    return parts
  }

  /** To the front of the top layer, past anything the page has put there since. */
  function raise() {
    const { host } = overlay()
    if (typeof host.showPopover !== 'function') return
    try {
      if (host.matches(':popover-open')) host.hidePopover()
      host.showPopover()
    } catch {}
  }

  const span = (className, textContent = '') => Object.assign(document.createElement('span'), { className, textContent })

  /** The tag back to Claude's name. */
  const nameTag = () => parts.tag.replaceChildren(span('text', 'Claude'))

  /** Shows these in the tag for a while, then the name again. */
  function say(nodes, ms = 1600) {
    const { tag } = overlay()
    tag.replaceChildren(...nodes)
    clearTimeout(tagTimer)
    tagTimer = setTimeout(nameTag, ms)
    linger()
  }

  /** Moves the cursor to x, y in the viewport, and resolves once it's there. */
  async function cursorTo(x, y) {
    if (!watched()) return
    const { cursor } = overlay()
    raise()
    clearTimeout(hideTimer)
    clearTimeout(tagTimer)
    nameTag()
    const from = at ?? { x: x + 60, y: y + 60 }
    const ms = reducedMotion.matches ? 0 : Math.min(450, 120 + Math.hypot(x - from.x, y - from.y) / 3)
    cursor.style.transition = 'none'
    cursor.style.transform = `translate(${from.x}px, ${from.y}px)`
    cursor.style.opacity = '1'
    cursor.getBoundingClientRect()
    cursor.style.transition = `transform ${ms}ms cubic-bezier(.3, .7, .4, 1), opacity 200ms`
    cursor.style.transform = `translate(${x}px, ${y}px)`
    at = { x, y }
    if (ms) await sleep(ms)
  }

  /** The cursor and outline fade a while after Claude's last action. */
  function linger() {
    if (!parts) return
    clearTimeout(hideTimer)
    hideTimer = setTimeout(() => {
      parts.cursor.style.opacity = '0'
      parts.outline.style.opacity = '0'
      at = null
    }, 2500)
  }

  /** Outlines what Claude's acting on. */
  function outline(el) {
    if (!watched()) return
    clearTimeout(outlineTimer)
    const r = el.getBoundingClientRect()
    Object.assign(overlay().outline.style, {
      transform: `translate(${r.x - 5}px, ${r.y - 5}px)`,
      width: `${r.width + 10}px`,
      height: `${r.height + 10}px`,
      opacity: '1',
    })
  }

  /** Once Claude's acted: the outline goes, as what it outlined may have too, and the cursor goes back in front of
   * anything the action put in the top layer, like a dialog. */
  function acted() {
    if (!parts) return
    requestAnimationFrame(raise)
    clearTimeout(outlineTimer)
    outlineTimer = setTimeout(() => (parts.outline.style.opacity = '0'), 600)
  }

  /** The arrow presses, and a ring spreads from its tip. */
  function pressDown(x, y) {
    if (!watched()) return
    const { root, cursor } = overlay()
    raise()
    cursor.classList.add('down')
    setTimeout(() => cursor.classList.remove('down'), 140)
    const ring = document.createElement('div')
    ring.className = 'ring'
    ring.style.left = `${x}px`
    ring.style.top = `${y}px`
    root.append(ring)
    ring
      .animate([{ transform: 'scale(.2)', opacity: 1 }, { transform: 'scale(1)', opacity: 0.9, offset: 0.5 }, { transform: 'scale(1.1)', opacity: 0 }], { duration: 600, easing: 'cubic-bezier(.2, .6, .3, 1)' })
      .finished.finally(() => ring.remove())
    linger()
  }

  /** Spells text out in the tag behind a caret, and resolves once it's all there. */
  async function typeOut(text) {
    if (!watched()) return
    const shown = span('text')
    say([shown, span('caret')], 60_000)
    const ms = reducedMotion.matches ? 0 : Math.min(700, text.length * 30)
    const start = performance.now()
    for (;;) {
      const done = ms && watched() ? Math.min(1, (performance.now() - start) / ms) : 1
      shown.textContent = text.slice(0, Math.ceil(done * text.length))
      if (done === 1) break
      await sleep(16)
    }
    clearTimeout(tagTimer)
    tagTimer = setTimeout(nameTag, 1200)
  }

  function keycap(key) {
    if (watched()) say([span('key', KEY_LABELS[key] ?? (key.length === 1 ? key.toUpperCase() : key))])
  }

  /** Brings el into view, outlines it and moves the cursor to its middle, which is returned: where it is once the cursor gets there. */
  async function reach(el, scroll = true) {
    if (scroll) el.scrollIntoView({ block: 'center', inline: 'center' })
    const middle = () => {
      const r = el.getBoundingClientRect()
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
    }
    outline(el)
    const { x, y } = middle()
    await cursorTo(x, y)
    outline(el)
    return middle()
  }

  /** A click as a pointer would make it, so handlers listening for pointer or mouse events see one too. */
  async function click(target) {
    const el = need(target)
    const { x, y } = await reach(el)
    pressDown(x, y)
    const mouse = { bubbles: true, cancelable: true, composed: true, view: window, button: 0, clientX: x, clientY: y }
    const pointer = { ...mouse, pointerId: 1, pointerType: 'mouse', isPrimary: true }
    el.dispatchEvent(new PointerEvent('pointerdown', pointer))
    el.dispatchEvent(new MouseEvent('mousedown', mouse))
    el.focus?.()
    el.dispatchEvent(new PointerEvent('pointerup', pointer))
    el.dispatchEvent(new MouseEvent('mouseup', mouse))
    el.dispatchEvent(new MouseEvent('click', mouse))
    acted()
    return el
  }

  /**
   * Types text into a field, replacing what's there. The value goes in through
   * the element's own setter, so frameworks that track it (React) see the change.
   */
  async function fill(target, text) {
    const el = need(target)
    await reach(el)
    el.focus()
    await typeOut(el.type === 'password' ? '•'.repeat(Math.min(text.length, 12)) : text.length > 40 ? `${text.slice(0, 40)}…` : text)
    if (el.isContentEditable) {
      el.textContent = text
    } else {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement : el instanceof HTMLSelectElement ? HTMLSelectElement : HTMLInputElement
      Object.getOwnPropertyDescriptor(proto.prototype, 'value').set.call(el, text)
    }
    el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: text }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    acted()
    return el
  }

  /** Presses a key on the focused element, or target. Enter in a form's field submits it, as a real one would. */
  async function press(key, target) {
    const el = target ? need(target) : document.activeElement ?? document.body
    if (target) await reach(el)
    else if (!at && el !== document.body && watched()) await reach(el, false)
    keycap(key)
    const init = { key, bubbles: true, cancelable: true, composed: true }
    const go = el.dispatchEvent(new KeyboardEvent('keydown', init))
    el.dispatchEvent(new KeyboardEvent('keyup', init))
    if (go && key === 'Enter' && el instanceof HTMLInputElement && el.form) el.form.requestSubmit()
    acted()
    return el
  }

  /** What an element (the page, by default) reads as, without markup. */
  const text = (target = document.body) => need(target).innerText

  const helpers = { $, $$, waitFor, sleep, click, fill, press, text }
  const AsyncFunction = (async () => {}).constructor

  async function run(code) {
    let fn
    try {
      // An expression gives its value; anything else runs as a function body, so it can return one.
      fn = new AsyncFunction(...Object.keys(helpers), `return (${code}\n)`)
    } catch (err) {
      if (err instanceof EvalError) throw new Error("The page's Content-Security-Policy doesn't allow running code (no 'unsafe-eval')")
      fn = new AsyncFunction(...Object.keys(helpers), code)
    }
    return fn(...Object.values(helpers))
  }

  // ── Screenshots ──

  /** The page as the user sees it, or one element, or (full) the whole page, as a PNG data URL. */
  async function screenshot(selector, full) {
    const { domToPng } = await import('/__badger/screenshot.js')
    const el = selector ? need(selector) : document.documentElement
    const viewport = !selector && !full
    return domToPng(el, {
      scale: Math.min(devicePixelRatio, 2),
      timeout: 10_000,
      filter: (node) => !(node instanceof Element && node.hasAttribute(CURSOR_ATTR)),
      ...(viewport
        ? { width: innerWidth, height: innerHeight, style: { transform: `translate(${-scrollX}px, ${-scrollY}px)` } }
        : {}),
    })
  }

  // ── Connection to Badger ──

  let ws
  let retry = 0
  const state = (active) => ({ type: 'state', url: location.href, title: document.title, visible: document.visibilityState === 'visible', active })
  const send = (message) => ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify(message))
  // Badger's panel around the page, which reloads it where it last was. Only Badger may frame a preview (its frame-ancestors).
  const moved = () =>
    window.parent !== window &&
    window.parent.postMessage({ type: 'badger:preview-location', path: location.pathname + location.search + location.hash }, '*')
  const navigated = () => (send(state(false)), moved())
  moved()
  // Input in the page, for Badger's time tracking, which can't see into another origin's frame. At most once a second.
  let inputAt = 0
  const input = (kind) => {
    const now = Date.now()
    if (window.parent === window || now - inputAt < 1000) return
    inputAt = now
    window.parent.postMessage({ type: 'badger:preview-input', kind }, '*')
  }
  for (const [event, kind] of [['keydown', 'key'], ['pointerdown', 'pointer'], ['wheel', 'pointer'], ['touchmove', 'pointer']]) {
    addEventListener(event, () => input(kind), { capture: true, passive: true })
  }

  async function handle(message) {
    const { id, op } = message
    try {
      let value
      if (op === 'run') value = render(await run(message.code))
      else if (op === 'logs') value = logs.filter((l) => l.n > (message.after ?? 0))
      else if (op === 'clear_logs') value = void logs.splice(0)
      else if (op === 'screenshot') value = await screenshot(message.selector, message.full)
      else if (op === 'goto') value = void setTimeout(() => location.assign(new URL(message.url, location.href)))
      else throw new Error(`Unknown request ${op}`)
      send({ type: 'result', id, ok: true, value })
    } catch (err) {
      // The bridge's own frames are noise: what matters is the code that was run, and the page's.
      const stack = err instanceof Error && err.stack ? err.stack.split('\n').filter((l) => !l.includes(BRIDGE_FILE)).join('\n') : undefined
      send({ type: 'result', id, ok: false, error: stack || (err instanceof Error ? err.message : brief(err)) })
    }
  }

  function connect() {
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/__badger/bridge`)
    ws.onopen = () => {
      retry = 0
      send(state(document.hasFocus()))
    }
    ws.onmessage = (e) => handle(JSON.parse(e.data))
    ws.onclose = () => {
      ws = undefined
      // Badger restarting; the browser logs each failed attempt, so they're kept sparse.
      setTimeout(connect, Math.min(30_000, 1000 * 2 ** retry++))
    }
  }
  connect()

  // Which page Claude acts on, when there are several: the one the user was last in.
  let lastSent = 0
  const touched = () => Date.now() - lastSent > 1000 && ((lastSent = Date.now()), send(state(true)))
  for (const type of ['pointerdown', 'keydown', 'focus']) addEventListener(type, touched, true)
  document.addEventListener('visibilitychange', () => send(state(false)))
  // Single-page apps move without loading a page.
  for (const method of ['pushState', 'replaceState']) {
    const original = history[method]
    history[method] = function (...args) {
      const result = original.apply(this, args)
      navigated()
      return result
    }
  }
  addEventListener('popstate', navigated)
  addEventListener('hashchange', navigated)
})()
