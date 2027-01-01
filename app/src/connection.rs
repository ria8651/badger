//! What the window opens, and the Connection menu that switches it: this Mac's Badger, or one of the hubs saved,
//! optionally with this Mac as one of that hub's runners. The loading page (loading/) shows progress and errors, and
//! the list of connections, where hubs are added, changed and removed.

use std::{
    collections::HashSet,
    net::{TcpStream, ToSocketAddrs},
    process::Command,
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    thread,
    time::Duration,
};

use serde::Serialize;
use tauri::{
    ipc::CapabilityBuilder,
    menu::{CheckMenuItem, Menu, MenuEvent, MenuItem, MenuItemKind, PredefinedMenuItem, Submenu},
    AppHandle, Manager, Runtime, Url,
};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

use crate::{
    config::{self, Config, Hub},
    node, runner, server, updater, window,
};

/// What Badger's page may ask of the app, wherever it's served from (capabilities/default.json says so for localhost).
const PAGE_PERMISSIONS: [&str; 11] = [
    "core:window:allow-is-fullscreen",
    "core:window:allow-start-dragging",
    "core:window:allow-internal-toggle-maximize",
    "allow-set-badge",
    "allow-notify",
    "allow-place-traffic-lights",
    "allow-update-ready",
    "allow-update-info",
    "allow-check-for-update",
    "allow-restart-for-update",
    "allow-ask-to-update",
];
/// How long a hub gets to answer before the window says it can't reach it.
const REACH_TIMEOUT: Duration = Duration::from_secs(5);
/// Where the Connection menu goes in the menu bar: after the app, File, Edit and View menus.
const MENU_POSITION: usize = 4;

#[derive(Default)]
pub struct State {
    /// The loading page's address, to go back to.
    loading: Mutex<Option<Url>>,
    /// What the loading page shows: progress, or what went wrong.
    status: Mutex<Status>,
    /// Bumped by each open, so a slow one that's been overtaken doesn't navigate.
    opening: AtomicU64,
    /// Hubs already let use the app's commands.
    allowed: Mutex<HashSet<String>>,
}

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
struct Status {
    text: String,
    error: Option<String>,
}

pub fn remember_loading_page(app: &AppHandle, url: Url) {
    *app.state::<State>().loading.lock().unwrap() = Some(url);
}

/// Opens what app.json says, after showing the loading page. Called at start and after every change.
pub fn open(app: &AppHandle) {
    let config = Config::read(app);
    let state = app.state::<State>();
    let ticket = state.opening.fetch_add(1, Ordering::SeqCst) + 1;
    set_status(app, "Starting Badger…", None);
    rebuild_menu(app, &config);
    show_loading(app, "");

    let app = app.clone();
    thread::spawn(move || {
        if let Err(e) = apply_runner(&app, &config) {
            error_dialog(&app, &e);
        }
        let url = match config.open_hub() {
            Some((_, hub)) => reach_hub(&app, &hub),
            None => server::local(&app, &config, |text| set_status(&app, text, None)),
        };
        if app.state::<State>().opening.load(Ordering::SeqCst) != ticket {
            return;
        }
        match url {
            Ok(url) => {
                if let Some(window) = window::main(&app) {
                    let _ = window.navigate(url);
                }
            }
            Err(message) => set_status(&app, "", Some(message)),
        }
    });
}

/// Runs this Mac as the open hub's runner when that's ticked and there's a token for it, and stops it otherwise.
fn apply_runner(app: &AppHandle, config: &Config) -> Result<(), String> {
    match config.open_hub() {
        Some((Hub { runner: true, .. }, hub)) => {
            let token = config::token(&hub).ok_or_else(|| format!("There's no runner token for {hub} yet."))?;
            runner::ensure(app, &hub, &token)
                .map_err(|e| format!("Couldn't run chats on this Mac: {e}"))
        }
        _ => Ok(runner::stop(app)),
    }
}

/// The hub's address, once it answers and may use the app's commands as the local Badger does.
fn reach_hub(app: &AppHandle, hub: &Url) -> Result<Url, String> {
    // Saved before the form said no: letting it use the app (below) would crash it.
    config::check_host(hub)?;
    let host = hub.host_str().unwrap_or_default();
    set_status(app, &format!("Connecting to {host}…"), None);
    let port = hub.port_or_known_default().unwrap_or(443);
    let reachable = (host, port)
        .to_socket_addrs()
        .map(|mut addrs| addrs.any(|a| TcpStream::connect_timeout(&a, REACH_TIMEOUT).is_ok()))
        .unwrap_or(false);
    if !reachable {
        return Err(format!("Can't reach {host}. Check it's running and that this Mac can get to it."));
    }
    let origin = hub.origin().ascii_serialization();
    if app.state::<State>().allowed.lock().unwrap().insert(origin.clone()) {
        let id = format!("hub-{}", app.state::<State>().allowed.lock().unwrap().len());
        let capability = PAGE_PERMISSIONS
            .into_iter()
            .fold(CapabilityBuilder::new(id).window("main-*").remote(format!("{origin}/*")), |c, p| c.permission(p));
        app.add_capability(capability).map_err(|e| format!("Couldn't let {host} use the app: {e}"))?;
    }
    Ok(hub.clone())
}

fn set_status(app: &AppHandle, text: &str, error: Option<String>) {
    let status = Status { text: text.into(), error };
    *app.state::<State>().status.lock().unwrap() = status.clone();
    if let Some(window) = window::main(&app) {
        let json = serde_json::to_string(&status).expect("status serializes");
        let _ = window.eval(format!("window.__badgerStatus?.({json})"));
    }
}

/// Shows the loading page, at `hash`: empty for progress, `connections` for the list.
fn show_loading(app: &AppHandle, hash: &str) {
    let Some(mut url) = app.state::<State>().loading.lock().unwrap().clone() else { return };
    url.set_fragment((!hash.is_empty()).then_some(hash));
    if let Some(window) = window::main(&app) {
        let _ = window.navigate(url);
    }
}

fn error_dialog(app: &AppHandle, message: &str) {
    app.dialog().message(message).title("Badger").kind(MessageDialogKind::Error).show(|_| {});
}

// ── The Connection menu ──

pub fn rebuild_menu(app: &AppHandle, config: &Config) {
    let build = || -> tauri::Result<Menu<_>> {
        let menu = Menu::default(app)?;
        let items = menu.items()?;
        // Under About in the app's own menu: Restart to Update once an update's downloaded, till then a check.
        if let Some(MenuItemKind::Submenu(app_menu)) = items.first() {
            let item = match updater::version(app) {
                Some(version) => MenuItem::with_id(app, "update", format!("Restart to Update to {version}…"), true, None::<&str>)?,
                None => MenuItem::with_id(app, "check-update", "Check for Updates…", true, None::<&str>)?,
            };
            app_menu.insert(&item, 1)?;
        }
        // At the top of View: loads the page again, say after the hub it's from has been updated.
        let view_menu = items.iter().find_map(|item| match item {
            MenuItemKind::Submenu(menu) if menu.text().is_ok_and(|text| text == "View") => Some(menu),
            _ => None,
        });
        if let Some(view_menu) = view_menu {
            view_menu.insert(&MenuItem::with_id(app, "reload", "Reload", true, Some("CmdOrCtrl+R"))?, 0)?;
            view_menu.insert(&PredefinedMenuItem::separator(app)?, 1)?;
        }
        menu.insert(&connection_menu(app, config)?, MENU_POSITION)?;
        Ok(menu)
    };
    if let Ok(menu) = build() {
        let _ = app.set_menu(menu);
    }
}

fn connection_menu<R: Runtime>(app: &AppHandle<R>, config: &Config) -> tauri::Result<Submenu<R>> {
    let open = config.open_hub().map(|(hub, _)| hub);
    // ⌘1 for this Mac, then the hubs in order, as far as ⌘9.
    let shortcut = |i: usize| (i < 9).then(|| format!("CmdOrCtrl+{}", i + 1));
    let menu = Submenu::new(app, "Connection", true)?;
    menu.append(&CheckMenuItem::with_id(app, "local", "This Mac", true, open.is_none(), shortcut(0))?)?;
    for (i, hub) in config.hubs.iter().enumerate() {
        let (id, checked) = (format!("hub:{}", hub.id), open.is_some_and(|o| o.id == hub.id));
        menu.append(&CheckMenuItem::with_id(app, id, hub.label(), true, checked, shortcut(i + 1))?)?;
    }
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&MenuItem::with_id(app, "manage", "Manage Connections…", true, None::<&str>)?)?;
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&MenuItem::with_id(app, "logs", "Show Logs", true, None::<&str>)?)?;
    Ok(menu)
}

pub fn on_menu(app: &AppHandle, event: MenuEvent) {
    let mut config = Config::read(app);
    match event.id().as_ref() {
        "local" => {
            config.open = None;
            save_and_open(app, &config);
        }
        id if id.starts_with("hub:") => {
            let id = &id["hub:".len()..];
            if config.hub(id).is_none() {
                return rebuild_menu(app, &config);
            }
            config.open = Some(id.to_string());
            save_and_open(app, &config);
        }
        "manage" => {
            // One still opening would navigate away from the list once it's ready.
            app.state::<State>().opening.fetch_add(1, Ordering::SeqCst);
            show_loading(app, "connections");
        }
        "update" => updater::offer(app),
        "check-update" => updater::check_now(app),
        "reload" => {
            if let Some(window) = window::main(app) {
                let _ = window.eval("location.reload()");
            }
        }
        "logs" => {
            if let Ok(dir) = node::log_path(app, "") {
                let _ = Command::new("/usr/bin/open").arg(dir).spawn();
            }
        }
        _ => {}
    }
}

fn save_and_open(app: &AppHandle, config: &Config) {
    match config.save(app) {
        Ok(()) => open(app),
        Err(e) => error_dialog(app, &format!("Couldn't save the connection: {e}")),
    }
}

// ── Commands for the loading page ──

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Connections {
    hubs: Vec<HubView>,
    /// The hub open, by id; none for this Mac.
    open: Option<String>,
    /// The port this Mac's Badger is on.
    port: u16,
    status: Status,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HubView {
    id: String,
    name: String,
    /// What the menu calls it: its name, or its host.
    label: String,
    url: String,
    runner: bool,
    /// Whether the Keychain has a runner token for it, so the form's box can be left empty.
    has_token: bool,
}

/// What the loading page shows when it loads: the connections, and the progress or error. Off the main thread, as each
/// hub's Keychain look-up may ask first.
#[tauri::command(async)]
pub fn connections(app: AppHandle) -> Connections {
    let config = Config::read(&app);
    let hubs = config
        .hubs
        .iter()
        .map(|hub| HubView {
            id: hub.id.clone(),
            name: hub.name.clone(),
            label: hub.label(),
            url: hub.url.clone(),
            runner: hub.runner,
            has_token: hub.url().is_some_and(|url| config::token(&url).is_some()),
        })
        .collect();
    Connections {
        hubs,
        open: config.open_hub().map(|(hub, _)| hub.id.clone()),
        port: server::port(&config),
        status: app.state::<State>().status.lock().unwrap().clone(),
    }
}

/// Whether the Keychain has a runner token for the hub typed into the form.
#[tauri::command]
pub fn has_token(hub: String) -> bool {
    config::parse_hub(&hub).is_ok_and(|h| config::token(&h).is_some())
}

/// A hub's form, submitted: keeps the token, if one's given, and saves the hub, new if there's no id. Opens it again
/// if it's open, so what's changed takes effect. Answers with its id.
#[tauri::command]
pub fn save_hub(
    app: AppHandle,
    id: Option<String>,
    name: String,
    hub: String,
    runner: bool,
    token: String,
) -> Result<String, String> {
    let url = config::parse_hub(&hub)?;
    let mut config = Config::read(&app);
    let same = |h: &&Hub| Some(&h.id) != id.as_ref() && h.url().is_some_and(|u| u.origin() == url.origin());
    if let Some(other) = config.hubs.iter().find(same) {
        return Err(format!("{} is already here, as \"{}\".", url.authority(), other.label()));
    }
    let token = token.trim();
    if !token.is_empty() {
        config::set_token(&url, token)?;
    } else if runner && config::token(&url).is_none() {
        return Err("To run chats on this Mac, paste a runner token from the hub's Settings → Runners.".into());
    }
    let saved = Hub { id: id.unwrap_or_else(config::new_id), name: name.trim().into(), url: url.to_string(), runner };
    let id = saved.id.clone();
    let moved = config.hub(&id).and_then(Hub::url).filter(|old| old.origin() != url.origin());
    match config.hub_mut(&id) {
        Some(hub) => *hub = saved,
        None => config.hubs.push(saved),
    }
    if let Some(old) = moved {
        forget_token_if_unused(&config, &old);
    }
    config.save(&app)?;
    if config.open.as_deref() == Some(id.as_str()) {
        open(&app);
    } else {
        rebuild_menu(&app, &config);
    }
    Ok(id)
}

/// Opens a connection from the list: a hub by id, or this Mac's Badger with none.
#[tauri::command]
pub fn open_connection(app: AppHandle, id: Option<String>) -> Result<(), String> {
    let mut config = Config::read(&app);
    if id.as_deref().is_some_and(|id| config.hub(id).is_none()) {
        return Err("That hub isn't saved any more.".into());
    }
    config.open = id;
    config.save(&app)?;
    open(&app);
    Ok(())
}

/// Forgets a hub, and its runner token unless another hub at its address uses it. If it was open, this Mac's Badger
/// opens instead.
#[tauri::command]
pub fn remove_hub(app: AppHandle, id: String) -> Result<(), String> {
    let mut config = Config::read(&app);
    let Some(index) = config.hubs.iter().position(|h| h.id == id) else { return Ok(()) };
    if let Some(url) = config.hubs.remove(index).url() {
        forget_token_if_unused(&config, &url);
    }
    let was_open = config.open.as_deref() == Some(id.as_str());
    if was_open {
        config.open = None;
    }
    config.save(&app)?;
    if was_open {
        open(&app);
    } else {
        rebuild_menu(&app, &config);
    }
    Ok(())
}

/// Deletes the runner token for a hub's old address, unless another hub is there.
fn forget_token_if_unused(config: &Config, old: &Url) {
    if !config.hubs.iter().any(|h| h.url().is_some_and(|u| u.origin() == old.origin())) {
        config::delete_token(old);
    }
}

/// Opens what's configured again: after an error, or when the list's closed.
#[tauri::command]
pub fn reopen(app: AppHandle) {
    open(&app);
}
