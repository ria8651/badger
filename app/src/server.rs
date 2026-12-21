//! The app's own Badger: the one bundled in it, started on its port and stopped when it quits.

use std::{
    fs,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    process::Child,
    sync::Mutex,
    thread,
    time::{Duration, Instant},
};

use tauri::{AppHandle, Manager, Url};

use crate::{config::Config, node};

const DEFAULT_PORT: u16 = 3001;
/// How long the server gets to start answering. Its first start compiles the server with tsx.
const START_TIMEOUT: Duration = Duration::from_secs(60);

/// The server the app started, if it did. It runs until the app quits, even while the window shows a hub, so
/// switching back is quick and its chats carry on.
#[derive(Default)]
pub struct Server(Mutex<Option<Started>>);

struct Started {
    child: Child,
    /// What it was started with, so asking again for the same waits for this one rather than starting another.
    with: Settings,
}

#[derive(PartialEq, Clone)]
struct Settings {
    port: u16,
    workspace: String,
}

/// The port the app runs its own Badger on.
pub fn port(config: &Config) -> u16 {
    config.port.unwrap_or(DEFAULT_PORT)
}

/// The app's own Badger's address, once it's answering: the one it started already, if that's still going with these
/// settings, or a new one. `status` says what's happening meanwhile.
pub fn local(app: &AppHandle, config: &Config, status: impl Fn(&str)) -> Result<Url, String> {
    let with = Settings { port: port(config), workspace: node::workspace(config.workspace.as_deref()) };
    let port = with.port;
    let url = Url::parse(&format!("http://localhost:{port}/")).expect("a valid url");
    let server = app.state::<Server>();
    let log = node::log_path(app, "server.log")?;
    let pid = {
        // Held while it stops an old one and starts one, so two opens in quick succession can't both.
        let mut started = server.0.lock().unwrap();
        let ours = started.as_mut().is_some_and(|s| s.with == with && matches!(s.child.try_wait(), Ok(None)));
        if !ours {
            // One started with other settings is stopped. One that's exited is only forgotten: its pid may be
            // another process's by now.
            if let Some(mut old) = started.take() {
                if matches!(old.child.try_wait(), Ok(None)) {
                    node::terminate(old.child);
                }
            }
            // Anything else on its port, even another Badger, is left alone rather than opened: that's a hub to add.
            if TcpListener::bind(("127.0.0.1", port)).is_err() {
                return Err(format!(
                    "Something's already using port {port}, so the app can't run its Badger there.\n\n\
                     If it's a Badger you started, add it in Connection → Manage Connections… at localhost:{port}, or \
                     stop it and Try Again."
                ));
            }
            status("Starting the server…");
            let data = app.path().app_data_dir().map_err(|e| e.to_string())?.join("data");
            fs::create_dir_all(&data).map_err(|e| e.to_string())?;
            let env = [
                ("PORT", port.to_string()),
                ("HOST", "127.0.0.1".into()),
                ("DATA_DIR", data.display().to_string()),
                ("WORKSPACE_DIR", with.workspace.clone()),
            ];
            let child = node::spawn(app, "server/index.ts", &env, &log).map_err(|e| {
                format!("Nothing answers on port {port}, and the app can't start its own Badger.\n\n{e}")
            })?;
            *started = Some(Started { child, with });
        }
        started.as_ref().expect("started above").child.id()
    };

    let deadline = Instant::now() + START_TIMEOUT;
    loop {
        if answers(port) {
            return Ok(url);
        }
        let mut guard = server.0.lock().unwrap();
        // Gone, as the app's quitting, or another open has replaced it: that one's to wait for, not this.
        let Some(Started { child, .. }) = guard.as_mut().filter(|s| s.child.id() == pid) else {
            return Err("The server was stopped.".into());
        };
        if let Ok(Some(status)) = child.try_wait() {
            guard.take();
            return Err(format!("The server stopped ({status}).\n\n{}", node::tail(&log)));
        }
        if Instant::now() > deadline {
            let started = guard.take();
            drop(guard);
            if let Some(started) = started {
                node::terminate(started.child);
            }
            return Err(format!(
                "The server didn't start within {}s.\n\n{}",
                START_TIMEOUT.as_secs(),
                node::tail(&log)
            ));
        }
        drop(guard);
        thread::sleep(Duration::from_millis(250));
    }
}

/// Stops the server the app started. Its PTY host lives on, as it does outside the app, so terminals survive until
/// the next start.
pub fn stop(app: &AppHandle) {
    if let Some(started) = app.state::<Server>().0.lock().unwrap().take() {
        node::terminate(started.child);
    }
}

/// How many chats are working on the app's Badger, as its machines say; 0 if it hasn't started one, or it doesn't
/// answer.
pub fn running_chats(app: &AppHandle) -> u64 {
    let Some(port) = app.state::<Server>().0.lock().unwrap().as_ref().map(|s| s.with.port) else { return 0 };
    let Ok(mut s) = TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_millis(500)) else {
        return 0;
    };
    let _ = s.set_read_timeout(Some(Duration::from_secs(2)));
    // HTTP/1.0, so the answer comes whole rather than chunked, and ends when the connection does.
    let origin = format!("localhost:{port}");
    let request = format!("GET /api/machines HTTP/1.0\r\nHost: {origin}\r\nOrigin: http://{origin}\r\n\r\n");
    let mut response = String::new();
    if s.write_all(request.as_bytes()).is_err() || s.read_to_string(&mut response).is_err() {
        return 0;
    }
    let body = response.split_once("\r\n\r\n").map_or("", |(_, body)| body);
    let machines: Vec<serde_json::Value> = serde_json::from_str(body).unwrap_or_default();
    machines.iter().filter_map(|m| m["running"].as_u64()).sum()
}

/// Whether a Badger answers on the port: its config endpoint, not just anything listening.
fn answers(port: u16) -> bool {
    let Ok(mut s) = TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_millis(500)) else {
        return false;
    };
    let _ = s.set_read_timeout(Some(Duration::from_secs(2)));
    let request = format!("GET /api/config HTTP/1.1\r\nHost: localhost:{port}\r\nConnection: close\r\n\r\n");
    if s.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut head = [0u8; 12];
    s.read_exact(&mut head).is_ok() && head.ends_with(b" 200")
}
