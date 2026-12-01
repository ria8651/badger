//! Notifications, and telling the page which one was clicked so it can open that chat. A delegate hears about clicks,
//! so nothing polls: mac-notification-sys's wait_for_click polled the notification centre from the main thread twice a
//! second for every notification still showing, which after a day of them left too little main thread to scroll.

// NSUserNotification's deprecated, but its replacement only works for apps signed with a developer team, which this
// isn't.
#![allow(deprecated)]

use std::sync::OnceLock;

use objc2::{
    define_class, msg_send,
    rc::Retained,
    runtime::{AnyObject, ProtocolObject},
    MainThreadMarker, MainThreadOnly,
};
use objc2_foundation::{
    NSDictionary, NSObject, NSObjectProtocol, NSString, NSUserNotification, NSUserNotificationCenter,
    NSUserNotificationCenterDelegate,
};
use tauri::AppHandle;

use crate::window;

/// The page's number for a notification, kept in its userInfo.
const ID_KEY: &str = "badgerId";

static APP: OnceLock<AppHandle> = OnceLock::new();

define_class!(
    #[unsafe(super(NSObject))]
    #[name = "BadgerNotificationDelegate"]
    #[thread_kind = MainThreadOnly]
    struct Delegate;

    unsafe impl NSObjectProtocol for Delegate {}

    unsafe impl NSUserNotificationCenterDelegate for Delegate {
        #[unsafe(method(userNotificationCenter:didActivateNotification:))]
        fn did_activate(&self, center: &NSUserNotificationCenter, notification: &NSUserNotification) {
            center.removeDeliveredNotification(notification);
            let id = notification
                .userInfo()
                .and_then(|info| info.objectForKey(&NSString::from_str(ID_KEY)))
                .and_then(|id| id.downcast::<NSString>().ok())
                .and_then(|id| id.to_string().parse::<u64>().ok());
            if let (Some(app), Some(id)) = (APP.get(), id) {
                clicked(app, id);
            }
        }
    }
);

/// Listens for clicks. Call once, on the main thread, before any notification's shown.
pub fn setup(app: &AppHandle) {
    let Some(mtm) = MainThreadMarker::new() else { return };
    let _ = APP.set(app.clone());
    // Run unbundled (in development), there's no bundle for the notification centre to go by; this lends it the app's.
    let _ = mac_notification_sys::set_application(&app.config().identifier);
    let delegate: Retained<Delegate> = unsafe { msg_send![Delegate::alloc(mtm), init] };
    let center = NSUserNotificationCenter::defaultUserNotificationCenter();
    unsafe { center.setDelegate(Some(ProtocolObject::from_ref(&*delegate))) };
    // The centre doesn't keep its delegate alive, and this one's for the app's life.
    std::mem::forget(delegate);
}

fn show(id: u64, title: &str, body: &str) {
    let notification = NSUserNotification::new();
    notification.setTitle(Some(&NSString::from_str(title)));
    notification.setInformativeText(Some(&NSString::from_str(body)));
    let value = Retained::into_super(Retained::into_super(NSString::from_str(&id.to_string())));
    let info = NSDictionary::<NSString, AnyObject>::from_retained_objects(&[&*NSString::from_str(ID_KEY)], &[value]);
    unsafe { notification.setUserInfo(Some(&info)) };
    NSUserNotificationCenter::defaultUserNotificationCenter().deliverNotification(&notification);
}

fn clicked(app: &AppHandle, id: u64) {
    window::show(app);
    if let Some(window) = window::main(app) {
        let _ = window.eval(format!("window.__badgerNotification?.({id})"));
    }
}

/// Shows a notification; its `id` goes back to the page if it's clicked. The centre and its delegate live on the main
/// thread, so it's shown there.
pub fn notify(app: &AppHandle, id: u64, title: String, body: String) {
    let _ = app.run_on_main_thread(move || show(id, &title, &body));
}
