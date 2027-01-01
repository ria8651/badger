// Runs in Badger's page inside the app, before its own scripts. It only says what the app can do; the page decides
// when to use it (src/app.ts).
;(() => {
  if (window.top !== window || window.badgerApp) return
  const invoke = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args).catch(() => {})

  const clicks = new Map()
  // Notifications outlive the page (and the app), so ids start from the time, so an old one's click doesn't run a new
  // page's handler.
  let nextId = Date.now() * 1000
  window.badgerApp = {
    setBadge: (count) => invoke('set_badge', { count }),
    notify: (title, body, onClick) => {
      const id = ++nextId
      clicks.set(id, onClick)
      // Only clicks come back, so forget the oldest once there are plenty.
      if (clicks.size > 100) clicks.delete(clicks.keys().next().value)
      invoke('notify', { id, title, body })
    },
    startDrag: () => invoke('plugin:window|start_dragging'),
    toggleZoom: () => invoke('plugin:window|internal_toggle_maximize'),
    placeTrafficLights: (left, middle) => invoke('place_traffic_lights', { left, middle }),
    isFullScreen: () => invoke('plugin:window|is_fullscreen'),
    onFullScreen: (listener) => (fullScreenListener = listener),
    updateReady: () => invoke('update_ready'),
    updateInfo: () => invoke('update_info'),
    // Not through invoke, which swallows errors: the page says why a check failed.
    checkForUpdate: () => window.__TAURI_INTERNALS__.invoke('check_for_update'),
    restartToUpdate: (asked) => invoke('restart_for_update', { asked: Boolean(asked) }),
    onUpdateReady: (listener) => (updateListener = listener),
    onFrameFailed: (listener) => (frameListeners.add(listener), () => frameListeners.delete(listener)),
  }
  let updateListener
  let fullScreenListener
  const frameListeners = new Set()
  // The app calls this when a frame in the page can't load (app/src/frames.rs), which WebKit otherwise leaves blank.
  window.__badgerFrameFailed = (failure) => frameListeners.forEach((listener) => listener(failure))
  // The app calls this as the window goes in and out of full screen (app/src/fullscreen.rs).
  window.__badgerFullScreen = (on) => fullScreenListener?.(on)
  // The app calls this once an update's downloaded.
  window.__badgerUpdateReady = (version) => updateListener?.(version)
  // The app calls this once a notification is clicked.
  window.__badgerNotification = (id) => {
    const onClick = clicks.get(id)
    clicks.delete(id)
    onClick?.()
  }
})()
