//! Updates from the GitHub releases (.github/workflows/release.yml publishes latest.json): checked at start, every few
//! hours and from "Check for Updates…", downloaded in the background, and installed when the app quits, or now from
//! "Restart to Update".
//! Restarting stops the app's Badger and runner, and their chats with them, so it's never done unasked.

use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    thread,
    time::Duration,
};

use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::{config::Config, connection, runner, server, window};

const CHECK_EVERY: Duration = Duration::from_secs(6 * 60 * 60);
/// The version builds made outside a release have (releases set theirs): they don't update.
const UNRELEASED: &str = "0.0.0";

/// Whether a check is under way, so two don't download the same update.
static CHECKING: AtomicBool = AtomicBool::new(false);
/// Whether the menu's check is under way, so clicking again doesn't start a second one.
static CHECKING_NOW: AtomicBool = AtomicBool::new(false);

/// An update downloaded and waiting to be installed.
#[derive(Default)]
pub struct Pending(Mutex<Option<(Update, Vec<u8>)>>);

/// Looks for an update now and then, downloading one when there is.
pub fn start(app: &AppHandle) {
    if app.package_info().version.to_string() == UNRELEASED {
        return;
    }
    let app = app.clone();
    thread::spawn(move || loop {
        if version(&app).is_none() {
            if let Err(e) = check(&app) {
                eprintln!("checking for an update failed: {e}");
            }
        }
        thread::sleep(CHECK_EVERY);
    });
}

/// From the menu: looks for an update now, and says what it found.
pub fn check_now(app: &AppHandle) {
    if CHECKING_NOW.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    thread::spawn(move || {
        check_and_say(&app);
        CHECKING_NOW.store(false, Ordering::SeqCst);
    });
}

fn check_and_say(app: &AppHandle) {
    let current = app.package_info().version.to_string();
    let say = |title: &str, message: String, kind| {
        app.dialog().message(message).title(title).kind(kind).blocking_show();
    };
    if current == UNRELEASED {
        return say("Badger", "This Badger wasn't built for a release, so it doesn't update.".into(), MessageDialogKind::Info);
    }
    match check(app) {
        Ok(true) => offer(app),
        Ok(false) => say("You're up to date", format!("Badger {current} is the newest version."), MessageDialogKind::Info),
        Err(e) => say("Couldn't check for updates", e.to_string(), MessageDialogKind::Error),
    }
}

/// Downloads an update if there is one and keeps it for installing; true once one's waiting, found now or before.
/// While another check is under way, waits for it first: if that one found an update, this one needn't fetch it.
fn check(app: &AppHandle) -> tauri_plugin_updater::Result<bool> {
    while CHECKING.swap(true, Ordering::SeqCst) {
        thread::sleep(Duration::from_millis(200));
    }
    let fetched = if version(app).is_some() { Ok(None) } else { tauri::async_runtime::block_on(fetch(app)) };
    let found = fetched.map(|update| {
        update.map(|update| {
            let version = update.0.version.clone();
            *app.state::<Pending>().0.lock().unwrap() = Some(update);
            version
        })
    });
    // Only once it's kept, so a check waiting on this one finds it.
    CHECKING.store(false, Ordering::SeqCst);
    if let Some(version) = found? {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || connection::rebuild_menu(&handle, &Config::read(&handle)));
        // The page shows a button for it too (src/app.ts).
        if let Some(window) = window::main(app) {
            let _ = window.eval(format!("window.__badgerUpdateReady?.({})", serde_json::json!(version)));
        }
    }
    Ok(version(app).is_some())
}

async fn fetch(app: &AppHandle) -> tauri_plugin_updater::Result<Option<(Update, Vec<u8>)>> {
    let Some(update) = app.updater()?.check().await? else { return Ok(None) };
    let bytes = update.download(|_, _| {}, || {}).await?;
    Ok(Some((update, bytes)))
}

/// The version downloaded and waiting, if one is.
pub fn version(app: &AppHandle) -> Option<String> {
    app.state::<Pending>().0.lock().unwrap().as_ref().map(|(update, _)| update.version.clone())
}

/// Puts the downloaded update in place of this app, so the next start is the new version. Called as it quits.
pub fn install(app: &AppHandle) {
    if let Some((update, bytes)) = app.state::<Pending>().0.lock().unwrap().take() {
        if let Err(e) = update.install(bytes) {
            eprintln!("installing the update failed: {e}");
        }
    }
}

/// From the menu, or once a check from it finds one: shows the update waiting in the page, which says what's new and
/// offers to restart (src/app.ts). A page that can't, like an older hub's or the list of connections, has the app ask.
pub fn offer(app: &AppHandle) {
    let Some(window) = window::main(app) else { return ask(app) };
    window::show(app);
    let _ = window.eval("window.__badgerShowUpdate ? window.__badgerShowUpdate() : window.__TAURI_INTERNALS__.invoke('ask_to_update')");
}

/// Offers to restart into the update waiting, in a dialog of the app's.
fn ask(app: &AppHandle) {
    let Some(version) = version(app) else { return };
    let app = app.clone();
    thread::spawn(move || {
        let now = app
            .dialog()
            .message("It'll be installed when Badger quits, or you can restart to update now.")
            .title(format!("Badger {version} is ready"))
            .buttons(MessageDialogButtons::OkCancelCustom("Restart to Update".into(), "Later".into()))
            .blocking_show();
        if now {
            restart_to_update(&app, false);
        }
    });
}

/// Installs the update and starts again, after asking if that would stop chats, unless the page already has.
pub fn restart_to_update(app: &AppHandle, asked: bool) {
    let Some(version) = version(app) else { return };
    let app = app.clone();
    thread::spawn(move || {
        if !asked && busy(&app) {
            let go = app
                .dialog()
                .message("Chats running on this Mac will stop. You can carry on with them once Badger's back.")
                .title(format!("Restart to update to {version}?"))
                .buttons(MessageDialogButtons::OkCancelCustom("Restart".into(), "Not Now".into()))
                .blocking_show();
            if !go {
                return;
            }
        }
        runner::stop(&app);
        server::stop(&app);
        install(&app);
        app.restart();
    });
}

/// Whether restarting would stop chats: ones working on the app's Badger, or any this Mac runs for a hub.
fn busy(app: &AppHandle) -> bool {
    runner::running(app) || server::running_chats(app) > 0
}

// ── Commands for the page (window.badgerApp, from inject.js) ──

/// The version downloaded and waiting, for the page's button: asked as it loads.
#[tauri::command]
pub fn update_ready(app: AppHandle) -> Option<String> {
    version(&app)
}

/// Settings' Check for Updates: looks now, and gives the version waiting, if one is, found now or before. The page says
/// what it found, so unlike the menu's check there's no dialog. Async, so the check doesn't hold up the main thread.
#[tauri::command]
pub async fn check_for_update(app: AppHandle) -> Result<Option<String>, String> {
    if app.package_info().version.to_string() == UNRELEASED {
        return Err("This Badger wasn't built for a release, so it doesn't update.".into());
    }
    tauri::async_runtime::spawn_blocking(move || check(&app).map(|_| version(&app)).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

/// The update waiting, for the page to show before restarting into it: its version, this one, the changelog it was
/// released with (latest.json's notes), and whether restarting would stop chats. Async, so asking the app's Badger
/// about its chats doesn't hold up the main thread.
#[tauri::command]
pub async fn update_info(app: AppHandle) -> Option<serde_json::Value> {
    let mut info = {
        let pending = app.state::<Pending>();
        let pending = pending.0.lock().unwrap();
        let (update, _) = pending.as_ref()?;
        serde_json::json!({ "version": update.version, "current": update.current_version, "notes": update.body })
    };
    info["busy"] = busy(&app).into();
    Some(info)
}

/// The page's Restart: once it's asked about the chats that would stop (`asked`), or for the app to ask, as an older
/// page leaves it to.
#[tauri::command]
pub fn restart_for_update(app: AppHandle, asked: Option<bool>) {
    restart_to_update(&app, asked.unwrap_or(false));
}

/// From a page that can't show the update itself (offer).
#[tauri::command]
pub fn ask_to_update(app: AppHandle) {
    ask(&app);
}
