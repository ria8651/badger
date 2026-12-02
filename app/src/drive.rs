//! Driving the app from a script (scripts/app.mjs), in debug builds started with BADGER_DRIVE_PORT: a local HTTP port
//! that runs JavaScript in the window's page and answers with what it returned, and says which window it is, to
//! screenshot. The page sends each result back to the port itself, with fetch, so it needs none of the app's commands;
//! a page on https, or with a CSP limiting what it connects to, can't, so its scripts time out.
//!
//!   POST /run      the body, a function's source, called in the page (awaited); answers {ok, value} or {ok, error}
//!   POST /show     brings the window to the front
//!   GET  /window   {id, url}: the window's number, for `screencapture -l`, and the page it's showing
//!
//! Each needs an X-Badger-Drive header, which a web page can't send to another origin without asking first, and this
//! never says yes: otherwise any site open in a browser could run scripts in Badger's page.

use std::{
    collections::{hash_map::RandomState, HashMap},
    hash::{BuildHasher, Hasher},
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    sync::{mpsc, Arc, Mutex},
    thread,
    time::Duration,
};

use objc2::{msg_send, runtime::AnyObject};
use tauri::AppHandle;

use crate::window;

/// How long a script gets to finish in the page.
const TIMEOUT: Duration = Duration::from_secs(120);
/// How long a client gets to send its request.
const READ_TIMEOUT: Duration = Duration::from_secs(10);
/// The most a request may send: a script, or a result coming back.
const MAX_BODY: usize = 16 << 20;
const HEADER: &str = "x-badger-drive";

type Waiting = Arc<Mutex<HashMap<u64, mpsc::Sender<String>>>>;

struct Request {
    method: String,
    path: String,
    allowed: bool,
    body: String,
}

/// Listens on BADGER_DRIVE_PORT, if it's set.
pub fn start(app: &AppHandle) {
    let Some(port) = std::env::var("BADGER_DRIVE_PORT").ok().and_then(|p| p.parse::<u16>().ok()) else { return };
    let listener = match TcpListener::bind(("127.0.0.1", port)) {
        Ok(l) => l,
        Err(e) => return eprintln!("couldn't listen on {port} for scripts: {e}"),
    };
    eprintln!("driving: http://127.0.0.1:{port}");
    let waiting: Waiting = Arc::default();
    let app = app.clone();
    thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let (app, waiting) = (app.clone(), waiting.clone());
            thread::spawn(move || {
                let _ = stream.set_read_timeout(Some(READ_TIMEOUT));
                if let Some(request) = read_request(&stream) {
                    let (status, answer) = handle(&app, &waiting, port, request);
                    respond(stream, status, &answer);
                }
            });
        }
    });
}

fn handle(app: &AppHandle, waiting: &Waiting, port: u16, request: Request) -> (u16, String) {
    let Request { method, path, allowed, body } = request;
    // Results come from the page, which can't send the header; their ids are random, so they can't be made up.
    if method == "POST" && path.starts_with("/result/") {
        if let Some(tx) = path["/result/".len()..].parse().ok().and_then(|id: u64| waiting.lock().unwrap().remove(&id)) {
            let _ = tx.send(body);
        }
        return (204, String::new());
    }
    if !allowed {
        return (403, String::new());
    }
    match (method.as_str(), path.as_str()) {
        ("POST", "/run") => {
            let Some(window) = window::main(app) else { return (503, r#"{"ok":false,"error":"no window"}"#.into()) };
            let id = RandomState::new().build_hasher().finish();
            let (tx, rx) = mpsc::channel();
            waiting.lock().unwrap().insert(id, tx);
            // The source goes in as a string and is compiled inside the try, so a syntax error comes back as one
            // rather than leaving the page silent. As a script, so a trailing `;` or comment is fine; in parentheses
            // if that isn't a function, like an anonymous `function () {}`. WebKit's stack doesn't say the message.
            let source = serde_json::to_string(&body).expect("a string serializes");
            let script = format!(
                "(async () => {{ let r; try {{ const src = {source}; let f; try {{ f = (0, eval)(src) }} \
                 catch (e) {{ if (!(e instanceof SyntaxError)) throw e }} if (typeof f !== 'function') f = (0, eval)('(' + src + '\\n)'); \
                 const v = await f(); r = {{ ok: true, value: v === undefined ? null : v }} }} \
                 catch (e) {{ r = {{ ok: false, error: e && e.stack ? `${{e}}\\n${{e.stack}}` : String(e) }} }} let s; try {{ s = JSON.stringify(r) }} \
                 catch (e) {{ s = JSON.stringify({{ ok: false, error: 'the result isn\\'t JSON: ' + e }}) }} \
                 fetch('http://127.0.0.1:{port}/result/{id}', {{ method: 'POST', body: s, mode: 'no-cors' }}) }})()"
            );
            if let Err(e) = window.eval(script) {
                waiting.lock().unwrap().remove(&id);
                return (500, serde_json::json!({ "ok": false, "error": e.to_string() }).to_string());
            }
            let answer = rx.recv_timeout(TIMEOUT);
            waiting.lock().unwrap().remove(&id);
            match answer {
                Ok(result) => (200, result),
                Err(_) => (504, r#"{"ok":false,"error":"no answer from the page: it navigated away, or can't reach this port"}"#.into()),
            }
        }
        // In front: WebKit slows the timers of a page it can't see, so one behind other windows runs differently.
        ("POST", "/show") => {
            let a = app.clone();
            let _ = app.run_on_main_thread(move || window::show(&a));
            (204, String::new())
        }
        ("GET", "/window") => {
            let Some(window) = window::main(app) else { return (503, r#"{"error":"no window"}"#.into()) };
            let (tx, rx) = mpsc::channel();
            let w = window.clone();
            // AppKit's, so asked on the main thread.
            let _ = app.run_on_main_thread(move || {
                let number: isize = w.ns_window().map(|ns| unsafe { msg_send![ns.cast::<AnyObject>(), windowNumber] }).unwrap_or(0);
                let _ = tx.send(number);
            });
            let id = rx.recv_timeout(Duration::from_secs(5)).unwrap_or(0);
            let url = window.url().map(|u| u.to_string()).unwrap_or_default();
            (200, serde_json::json!({ "id": id, "url": url }).to_string())
        }
        _ => (404, String::new()),
    }
}

/// An HTTP/1.x request, whole.
fn read_request(stream: &TcpStream) -> Option<Request> {
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    reader.read_line(&mut line).ok()?;
    let mut parts = line.split_whitespace();
    let (method, path) = (parts.next()?.to_string(), parts.next()?.to_string());
    let (mut length, mut allowed) = (0, false);
    loop {
        let mut header = String::new();
        if reader.read_line(&mut header).ok()? == 0 || header.trim().is_empty() {
            break;
        }
        if let Some((name, value)) = header.split_once(':') {
            if name.eq_ignore_ascii_case("content-length") {
                length = value.trim().parse().ok()?;
            }
            allowed |= name.trim().eq_ignore_ascii_case(HEADER);
        }
    }
    if length > MAX_BODY {
        return None;
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body).ok()?;
    Some(Request { method, path, allowed, body: String::from_utf8_lossy(&body).into_owned() })
}

fn respond(mut stream: TcpStream, status: u16, body: &str) {
    let response = format!(
        "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes());
}
