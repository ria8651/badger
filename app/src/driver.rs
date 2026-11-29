//! The test build's driver: a control server on localhost that runs JavaScript in the window's page and takes real
//! screenshots of it, so a test (scripts/app-test.mjs) or Claude can drive the app. Only in builds with the `driver`
//! feature; macOS has no WebDriver for WKWebView, so this stands in for one.
//!
//!   GET  /status      { url }
//!   POST /eval        the body runs in the page as an async function: an expression gives its value, a body can
//!                     `return` one. Answers { ok, value } or { ok: false, error }.
//!   GET  /screenshot  the page as a PNG, at the screen's scale
//!   POST /navigate    the body is the URL to go to
//!   POST /front       brings the window to the front: WebKit counts a covered window's page as hidden
//!
//! Each request needs the token the app was started with (BADGER_DRIVER_TOKEN) in an X-Badger-Driver header, and
//! comes from no web page: anything open in a browser could otherwise run code in the app, whose page runs terminals.

use std::{
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    sync::mpsc,
    thread,
    time::Duration,
};

use block2::RcBlock;
use objc2::{
    msg_send,
    rc::Retained,
    runtime::{AnyObject, NSObjectProtocol},
    sel, MainThreadMarker,
};
use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSImage};
use objc2_foundation::{NSDictionary, NSError, NSString};
use objc2_web_kit::{WKContentWorld, WKWebView};
use serde_json::{json, Value};
use tauri::{AppHandle, Url};

use crate::window;

const DEFAULT_PORT: u16 = 3199;
/// How long the page gets to answer.
const TIMEOUT: Duration = Duration::from_secs(60);
/// How long a request gets to arrive, and how big it may be.
const READ_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_BODY: usize = 8 << 20;

/// Starts the control server on BADGER_DRIVER_PORT, or 3199. Without BADGER_DRIVER_TOKEN, it doesn't.
pub fn start(app: &AppHandle) {
    let Some(token) = std::env::var("BADGER_DRIVER_TOKEN").ok().filter(|t| t.len() >= 16) else {
        return eprintln!("driver: not started, as BADGER_DRIVER_TOKEN isn't set (scripts/app-test.mjs sets it)");
    };
    let port = std::env::var("BADGER_DRIVER_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(DEFAULT_PORT);
    let listener = match TcpListener::bind(("127.0.0.1", port)) {
        Ok(listener) => listener,
        Err(e) => return eprintln!("driver: can't listen on port {port}: {e}"),
    };
    eprintln!("driver: listening on http://127.0.0.1:{port}");
    keep_visible(app);
    let app = app.clone();
    thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let (app, token) = (app.clone(), token.clone());
            thread::spawn(move || {
                let _ = serve(&app, &token, port, stream);
            });
        }
    });
}

fn serve(app: &AppHandle, token: &str, port: u16, mut stream: TcpStream) -> std::io::Result<()> {
    stream.set_read_timeout(Some(READ_TIMEOUT))?;
    let mut reader = BufReader::new(stream.try_clone()?.take(MAX_BODY as u64 + 64 * 1024));
    let mut line = String::new();
    reader.read_line(&mut line)?;
    let mut parts = line.split_whitespace();
    let (method, path) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
    let (mut length, mut host, mut allowed, mut web, mut expect) = (0, String::new(), false, false, false);
    loop {
        let mut header = String::new();
        if reader.read_line(&mut header)? == 0 || header.trim().is_empty() {
            break;
        }
        let Some((name, value)) = header.split_once(':') else { continue };
        let (name, value) = (name.trim().to_ascii_lowercase(), value.trim());
        match name.as_str() {
            "content-length" => length = value.parse().unwrap_or(usize::MAX),
            "host" => host = value.to_string(),
            "x-badger-driver" => allowed = value == token,
            // Only browsers send these: a page, not the script.
            "origin" | "sec-fetch-site" => web = true,
            "expect" => expect = value.eq_ignore_ascii_case("100-continue"),
            _ => {}
        }
    }
    // A name that's been pointed at 127.0.0.1 (DNS rebinding) arrives with its own Host.
    let local = host == format!("127.0.0.1:{port}") || host == format!("localhost:{port}");
    if !allowed || web || !local {
        return respond(&mut stream, ("403 Forbidden", "text/plain", b"Forbidden".to_vec()));
    }
    if length > MAX_BODY {
        return respond(&mut stream, ("413 Payload Too Large", "text/plain", b"Too large".to_vec()));
    }
    if expect {
        stream.write_all(b"HTTP/1.1 100 Continue\r\n\r\n")?;
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body)?;
    let body = String::from_utf8_lossy(&body).into_owned();

    let response = match (method, path) {
        ("GET", "/status") => json_response(status(app)),
        ("POST", "/eval") => json_response(eval(app, &body)),
        ("GET", "/screenshot") => match screenshot(app) {
            Ok(png) => ("200 OK", "image/png", png),
            Err(e) => json_response(Err(e)),
        },
        ("POST", "/navigate") => json_response(navigate(app, body.trim())),
        ("POST", "/front") => {
            window::show(app);
            json_response(Ok(json!({ "ok": true })))
        }
        _ => ("404 Not Found", "text/plain", b"Not found".to_vec()),
    };
    respond(&mut stream, response)
}

fn respond(stream: &mut TcpStream, (status, kind, bytes): (&str, &str, Vec<u8>)) -> std::io::Result<()> {
    write!(stream, "HTTP/1.1 {status}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", bytes.len())?;
    stream.write_all(&bytes)
}

fn json_response(result: Result<Value, String>) -> (&'static str, &'static str, Vec<u8>) {
    match result {
        Ok(value) => ("200 OK", "application/json", value.to_string().into_bytes()),
        Err(error) => ("500 Internal Server Error", "application/json", json!({ "ok": false, "error": error }).to_string().into_bytes()),
    }
}

fn status(app: &AppHandle) -> Result<Value, String> {
    let window = window::main(app).ok_or("There's no window.")?;
    Ok(json!({ "url": window.url().map_err(|e| e.to_string())?.as_str() }))
}

fn navigate(app: &AppHandle, url: &str) -> Result<Value, String> {
    let url = Url::parse(url).map_err(|_| format!("\"{url}\" isn't a URL."))?;
    window::main(app).ok_or("There's no window.")?.navigate(url).map_err(|e| e.to_string())?;
    Ok(json!({ "ok": true }))
}

/// WebKit counts a page as hidden while its window's covered, or on another Space, and pages act on that: they
/// throttle timers and skip animations, Badger's preview cursor among them. A test app is rarely the front window,
/// so it's told not to: a private WKWebView switch, fine in a test build. Checked every second, as the window's made
/// again now and then (window.rs).
fn keep_visible(app: &AppHandle) {
    let app = app.clone();
    thread::spawn(move || loop {
        if let Some(window) = window::main(&app) {
            let _ = window.with_webview(|webview| {
                let wk = unsafe { &*(webview.inner() as *const WKWebView) };
                if wk.respondsToSelector(sel!(_setWindowOcclusionDetectionEnabled:)) {
                    let _: () = unsafe { msg_send![wk, _setWindowOcclusionDetectionEnabled: false] };
                }
            });
        }
        thread::sleep(Duration::from_secs(1));
    });
}

/// Runs `f` on the main thread with the window's WKWebView, and waits for what it sends back.
fn with_webview<T: Send + 'static>(
    app: &AppHandle,
    f: impl FnOnce(&WKWebView, MainThreadMarker, mpsc::Sender<Result<T, String>>) + Send + 'static,
) -> Result<T, String> {
    let window = window::main(app).ok_or("There's no window.")?;
    let (tx, rx) = mpsc::channel();
    window
        .with_webview(move |webview| {
            // with_webview runs this on the main thread; inner() is the WKWebView.
            let mtm = MainThreadMarker::new().expect("on the main thread");
            let wk = unsafe { &*(webview.inner() as *const WKWebView) };
            f(wk, mtm, tx);
        })
        .map_err(|e| e.to_string())?;
    rx.recv_timeout(TIMEOUT).map_err(|_| format!("The page didn't answer in {}s.", TIMEOUT.as_secs()))?
}

/// The page's answer comes back as JSON text, with elements as their opening tags and exceptions as values, so only
/// code WebKit can't compile fails the call itself (the inner Err), and then it's tried again as a function body. A
/// timeout isn't retried: the code may still be running.
fn eval(app: &AppHandle, code: &str) -> Result<Value, String> {
    let answer = match call_async(app, &format!("return ({code}\n)"))? {
        Err(_) => call_async(app, code)?,
        ok => ok,
    }?;
    serde_json::from_str(&answer).map_err(|e| format!("The page's answer wasn't JSON: {e}"))
}

fn call_async(app: &AppHandle, body: &str) -> Result<Result<String, String>, String> {
    let wrapped = format!(
        "try {{\n\
           const value = await (async () => {{\n{body}\n}})()\n\
           const plain = (k, v) => v instanceof Element ? v.outerHTML.slice(0, v.outerHTML.indexOf('>') + 1) : v === undefined ? null : v\n\
           return JSON.stringify({{ ok: true, value: value ?? null }}, plain)\n\
         }} catch (e) {{\n\
           const stack = (e?.stack ?? '').split('\\n').filter((l) => l && l !== '@').join('\\n')\n\
           return JSON.stringify({{ ok: false, error: String(e) + (stack ? '\\n' + stack : '') }})\n\
         }}"
    );
    with_webview(app, move |wk, mtm, tx| {
        let handler = RcBlock::new(move |result: *mut AnyObject, error: *mut NSError| {
            let answer = if let Some(error) = unsafe { error.as_ref() } {
                Err(format!("{error:?}"))
            } else if let Some(result) = unsafe { (result as *const NSString).as_ref() } {
                Ok(result.to_string())
            } else {
                Ok("null".into())
            };
            let _ = tx.send(Ok(answer));
        });
        unsafe {
            wk.callAsyncJavaScript_arguments_inFrame_inContentWorld_completionHandler(
                &NSString::from_str(&wrapped),
                None,
                None,
                &WKContentWorld::pageWorld(mtm),
                Some(&handler),
            );
        }
    })
}

fn screenshot(app: &AppHandle) -> Result<Vec<u8>, String> {
    with_webview(app, |wk, _, tx| {
        let handler = RcBlock::new(move |image: *mut NSImage, error: *mut NSError| {
            let answer = match unsafe { (image.as_ref(), error.as_ref()) } {
                (Some(image), _) => png(image).ok_or_else(|| "Couldn't make a PNG of the snapshot.".to_string()),
                (None, Some(error)) => Err(format!("{error:?}")),
                (None, None) => Err("The snapshot came back empty.".into()),
            };
            let _ = tx.send(answer);
        });
        unsafe { wk.takeSnapshotWithConfiguration_completionHandler(None, &handler) };
    })
}

fn png(image: &NSImage) -> Option<Vec<u8>> {
    let tiff = image.TIFFRepresentation()?;
    let rep: Retained<NSBitmapImageRep> = NSBitmapImageRep::imageRepWithData(&tiff)?;
    let data = unsafe { rep.representationUsingType_properties(NSBitmapImageFileType::PNG, &NSDictionary::new()) }?;
    Some(data.to_vec())
}
