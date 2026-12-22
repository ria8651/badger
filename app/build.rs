// The app's commands, declared so each gets a permission (allow-<command>): without that, Tauri won't let a page
// served over http, as Badger's is, call any of them. capabilities/ and connection.rs grant them.
const COMMANDS: &[&str] = &[
    "set_badge",
    "notify",
    "place_traffic_lights",
    "update_ready",
    "update_info",
    "check_for_update",
    "restart_for_update",
    "ask_to_update",
    "connections",
    "has_token",
    "save_hub",
    "open_connection",
    "remove_hub",
    "reopen",
];

fn main() {
    let manifest = tauri_build::AppManifest::new().commands(COMMANDS);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest)).expect("couldn't run tauri-build");
}
