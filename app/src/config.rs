//! What the app opens, kept in `app.json` in its data folder and changed from its Connection menu: this Mac's own
//! Badger, or one of the hubs saved there. Runner tokens are kept in the Keychain instead, one per hub.

use std::{
    fs,
    path::PathBuf,
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Url};

#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(default)]
pub struct Config {
    /// The hubs saved, e.g. one on a NAS, in the menu's order. This Mac's Badger is always there too, before them.
    pub hubs: Vec<Hub>,
    /// The hub open, by id; none for this Mac's Badger.
    pub open: Option<String>,
    /// The port the app runs its own Badger on. Defaults to 3001; if something else has it, the app says so.
    pub port: Option<u16>,
    /// The folder new chats are offered when the app starts a server or runner. Defaults to your home.
    pub workspace: Option<PathBuf>,
    /// Where the traffic lights go, as the page last said (window::place_traffic_lights).
    pub traffic_lights: Option<TrafficLights>,
    /// The one hub the app used to keep, `connection: "hub"` when it was open: moved into `hubs` when read.
    #[serde(skip_serializing)]
    connection: Option<String>,
    #[serde(skip_serializing)]
    hub: Option<String>,
    #[serde(skip_serializing)]
    runner: bool,
}

/// A hub the app can open: the app only opens it, and runs this Mac as one of its runners if asked.
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Hub {
    pub id: String,
    /// What the menu calls it; empty for its host.
    #[serde(default)]
    pub name: String,
    pub url: String,
    /// While it's open, run its chats in this Mac's folders here too, as one of its runners.
    #[serde(default)]
    pub runner: bool,
}

impl Hub {
    pub fn url(&self) -> Option<Url> {
        Url::parse(&self.url).ok()
    }

    /// Its name, or its host (with the port, if it has one) when it hasn't one.
    pub fn label(&self) -> String {
        if !self.name.trim().is_empty() {
            return self.name.trim().to_string();
        }
        let Some(url) = self.url() else { return self.url.clone() };
        let host = url.host_str().unwrap_or("Hub");
        url.port().map_or(host.to_string(), |port| format!("{host}:{port}"))
    }
}

/// A new hub's id: unique enough among one Mac's hubs.
pub fn new_id() -> String {
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    format!("{nanos:x}")
}

/// The traffic lights' inset from the window's corner, in points.
#[derive(Serialize, Deserialize, Clone, Copy)]
pub struct TrafficLights {
    pub x: f64,
    pub y: f64,
}

impl TrafficLights {
    /// In from the sidebar bar's left edge, and centred on its middle (the inset is to the buttons' top, less a
    /// little macOS adds).
    pub fn beside(left: f64, middle: f64) -> TrafficLights {
        TrafficLights { x: left + 16.0, y: middle + 2.0 }
    }
}

impl Default for TrafficLights {
    /// The modern frame's: a 6pt margin around a 48pt bar.
    fn default() -> TrafficLights {
        TrafficLights::beside(6.0, 30.0)
    }
}

impl Config {
    /// A missing or broken file means the defaults.
    pub fn read(app: &AppHandle) -> Config {
        let Ok(dir) = app.path().app_data_dir() else { return Config::default() };
        let json = fs::read_to_string(dir.join("app.json")).unwrap_or_default();
        serde_json::from_str::<Config>(&json).unwrap_or_default().migrated()
    }

    /// The one hub the app used to keep, as the first of its hubs. Its id is fixed, since this runs on every read until
    /// the next save.
    fn migrated(mut self) -> Config {
        if let Some(url) = self.hub.take().filter(|_| self.hubs.is_empty()) {
            let hub = Hub { id: "1".into(), name: String::new(), url, runner: self.runner };
            if self.connection.as_deref() == Some("hub") {
                self.open = Some(hub.id.clone());
            }
            self.hubs.push(hub);
        }
        self
    }

    pub fn save(&self, app: &AppHandle) -> Result<(), String> {
        let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let json = serde_json::to_string_pretty(self).expect("config serializes");
        fs::write(dir.join("app.json"), json + "\n").map_err(|e| e.to_string())
    }

    pub fn hub(&self, id: &str) -> Option<&Hub> {
        self.hubs.iter().find(|h| h.id == id)
    }

    pub fn hub_mut(&mut self, id: &str) -> Option<&mut Hub> {
        self.hubs.iter_mut().find(|h| h.id == id)
    }

    /// The hub that's open, if one is and its address is good, with that address.
    pub fn open_hub(&self) -> Option<(&Hub, Url)> {
        let hub = self.hub(self.open.as_deref()?)?;
        Some((hub, hub.url()?))
    }
}

/// A hub's address as typed: an http(s) URL, `https://` assumed when there's no scheme, or `http://` for one on this
/// Mac (like localhost:3001).
pub fn parse_hub(typed: &str) -> Result<Url, String> {
    let typed = typed.trim();
    let local = ["localhost", "127.0.0.1"].iter().any(|h| typed == *h || typed.starts_with(&format!("{h}:")));
    let full = if typed.contains("://") {
        typed.to_string()
    } else if local {
        format!("http://{typed}")
    } else {
        format!("https://{typed}")
    };
    let url = Url::parse(&full).map_err(|_| format!("\"{typed}\" isn't an address."))?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err(format!("\"{typed}\" isn't a web address."));
    }
    check_host(&url)?;
    Ok(url)
}

/// Whether the app can open a hub at this host. Tauri can't let a page at an IPv6 address like [::1] use the app's
/// commands: it panics making the pattern.
pub fn check_host(url: &Url) -> Result<(), String> {
    if url.host_str().is_some_and(|host| host.starts_with('[')) {
        let host = url.authority();
        return Err(format!("{host} is an IPv6 address, which the app can't open. Use a name for it, like localhost."));
    }
    Ok(())
}

// ── Runner tokens, in the Keychain ──

const KEYCHAIN_SERVICE: &str = "Badger runner token";

fn account(hub: &Url) -> String {
    hub.origin().ascii_serialization()
}

pub fn token(hub: &Url) -> Option<String> {
    let bytes = security_framework::passwords::get_generic_password(KEYCHAIN_SERVICE, &account(hub)).ok()?;
    String::from_utf8(bytes).ok().filter(|t| !t.is_empty())
}

pub fn set_token(hub: &Url, token: &str) -> Result<(), String> {
    security_framework::passwords::set_generic_password(KEYCHAIN_SERVICE, &account(hub), token.as_bytes())
        .map_err(|e| format!("Couldn't keep the token in the Keychain: {e}"))
}

pub fn delete_token(hub: &Url) {
    let _ = security_framework::passwords::delete_generic_password(KEYCHAIN_SERVICE, &account(hub));
}
