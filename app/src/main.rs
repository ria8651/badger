//! Badger as a macOS app: a window (window.rs) onto this Mac's Badger, which it starts itself unless one is already
//! running, or onto a hub elsewhere (connection.rs). The page is the same web app a browser gets; inject.js tells it
//! what the app can do, and src/app.ts is the page's side of that.

mod config;
mod connection;
#[cfg(debug_assertions)]
mod drive;
#[cfg(feature = "driver")]
mod driver;
mod frames;
mod fullscreen;
mod node;
mod notification;
mod runner;
mod server;
mod updater;
mod window;

use tauri::{Manager, RunEvent, WebviewWindow, WindowEvent};

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(server::Server::default())
        .manage(runner::Runner::default())
        .manage(connection::State::default())
        .manage(updater::Pending::default())
        .invoke_handler(tauri::generate_handler![
            set_badge,
            notify,
            window::place_traffic_lights,
            updater::update_ready,
            updater::update_info,
            updater::check_for_update,
            updater::restart_for_update,
            updater::ask_to_update,
            connection::connections,
            connection::has_token,
            connection::save_hub,
            connection::open_connection,
            connection::remove_hub,
            connection::reopen,
        ])
        .setup(|app| {
            notification::setup(app.handle());
            fullscreen::watch(app.handle());
            let window = window::build(app.handle(), None, None)?;
            connection::remember_loading_page(app.handle(), window.url()?);
            connection::open(app.handle());
            updater::start(app.handle());
            #[cfg(debug_assertions)]
            drive::start(app.handle());
            #[cfg(feature = "driver")]
            driver::start(app.handle());
            Ok(())
        })
        .on_menu_event(connection::on_menu)
        // Closing the window keeps the app, and the chats on its server or runner, going; Cmd-Q quits.
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("couldn't build the app");

    app.run(|app, event| match event {
        RunEvent::Reopen { .. } => window::show(app),
        RunEvent::Exit => {
            runner::stop(app);
            server::stop(app);
            updater::install(app);
        }
        _ => {}
    });
}

// ── Commands for the page (window.badgerApp, from inject.js) ──

#[tauri::command]
fn set_badge(window: WebviewWindow, count: i64) {
    let _ = window.set_badge_count((count > 0).then_some(count));
}

/// Shows a notification, and tells the page if it's clicked, so its handler runs.
#[tauri::command]
fn notify(window: WebviewWindow, id: u64, title: String, body: String) {
    notification::notify(window.app_handle(), id, title, body);
}
