//! Tells the page when its window goes in and out of full screen, where macOS hides the traffic lights, so it can use
//! their spot (src/app.ts). Tauri only says the window's resized, and on the way out not until the lights are back.

use std::{panic, ptr::NonNull};

use block2::RcBlock;
use objc2::runtime::AnyObject;
use objc2_foundation::{NSNotification, NSNotificationCenter, NSString};
use tauri::{AppHandle, Manager};

/// AppKit's notifications, and what each says: the lights have gone once it's in, and come back as it starts to leave.
/// It's said again once it's out, for a page that loaded on the way: Tauri calls that full screen still.
const CHANGES: [(&str, bool); 3] = [
    ("NSWindowDidEnterFullScreenNotification", true),
    ("NSWindowWillExitFullScreenNotification", false),
    ("NSWindowDidExitFullScreenNotification", false),
];

/// Watches every window the app makes, for as long as it runs. Call on the main thread.
pub fn watch(app: &AppHandle) {
    for (name, on) in CHANGES {
        let app = app.clone();
        let block = RcBlock::new(move |notification: NonNull<NSNotification>| {
            // AppKit's frames are below this, so nothing may unwind out of it. Tauri does panic if it's asked about its
            // windows while closing one, which leaves full screen first (window::place_traffic_lights); that window's
            // page is going, so needn't hear.
            let _ = panic::catch_unwind(panic::AssertUnwindSafe(|| tell(&app, unsafe { notification.as_ref() }, on)));
        });
        // The center keeps the observer until it's removed, which it never is.
        unsafe {
            NSNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
                Some(&NSString::from_str(name)),
                None,
                None,
                &block,
            );
        }
    }
}

/// Tells the page in the window a notification's about.
fn tell(app: &AppHandle, notification: &NSNotification, on: bool) {
    let changed = notification.object();
    let Some(changed) = changed.as_deref().map(|window| window as *const AnyObject) else { return };
    // Only Badger's own windows: a video a preview makes full screen gets one of WebKit's.
    for window in app.webview_windows().into_values() {
        if window.ns_window().is_ok_and(|ns| ns.cast_const().cast::<AnyObject>() == changed) {
            let _ = window.eval(format!("window.__badgerFullScreen?.({on})"));
        }
    }
}
