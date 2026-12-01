//! Frames that can't load, like a preview's. WebKit leaves one blank and says nothing: error pages are the app's to
//! draw, and the public navigation delegate only hears about the top page. Its private one hears about every frame, so
//! that method's added to wry's delegate, and each failure goes to the page, which draws its own (PreviewFrame.tsx).
//! The page matches a failure to a preview by origin, so one the preview redirected to elsewhere is still left blank.

use std::{ffi::c_void, panic, ptr};

use objc2::{
    ffi, msg_send,
    rc::Retained,
    runtime::{AnyClass, AnyObject, Bool, Imp, Sel},
    sel,
};
use objc2_foundation::NSString;
use tauri::WebviewWindow;

/// Not failures: the frame went elsewhere first (a reload, or the panel closing), or the app took the navigation over.
const CANCELLED: (&str, isize) = ("NSURLErrorDomain", -999);
const INTERRUPTED: (&str, isize) = ("WebKitErrorDomain", 102);

/// Tells the window's page when one of its frames can't load.
pub fn watch(window: &WebviewWindow) {
    let _ = window.with_webview(|webview| unsafe { add_to_delegate(webview.inner()) });
}

unsafe fn add_to_delegate(webview: *mut c_void) {
    let webview = webview.cast::<AnyObject>();
    let delegate: *mut AnyObject = msg_send![webview, navigationDelegate];
    if delegate.is_null() {
        return;
    }
    let class = ffi::object_getClass(delegate) as *mut AnyClass;
    let imp: Imp = std::mem::transmute(
        failed
            as unsafe extern "C-unwind" fn(
                *mut AnyObject,
                Sel,
                *mut AnyObject,
                *mut AnyObject,
                *mut AnyObject,
                *mut AnyObject,
            ),
    );
    // Once per class: every window's delegate is wry's, and it's refused again after the first.
    ffi::class_addMethod(
        class,
        sel!(_webView:didFailProvisionalLoadWithRequest:inFrame:withError:),
        imp,
        c"v@:@@@@".as_ptr(),
    );
    // WebKit checks what its delegate answers to when it's set, so it's set again to be asked about this one too.
    let _: () = msg_send![webview, setNavigationDelegate: delegate];
}

unsafe extern "C-unwind" fn failed(
    _delegate: *mut AnyObject,
    _cmd: Sel,
    webview: *mut AnyObject,
    request: *mut AnyObject,
    frame: *mut AnyObject,
    error: *mut AnyObject,
) {
    // WebKit's own frames are below this, so nothing may unwind out of it: a panic would take the app down.
    let _ = panic::catch_unwind(panic::AssertUnwindSafe(|| report(webview, request, frame, error)));
}

/// Says why a frame couldn't load. It's private API, so everything's asked before it's used: if WebKit ever passes
/// something else, the frame's just left blank, as it was.
unsafe fn report(
    webview: *mut AnyObject,
    request: *mut AnyObject,
    frame: *mut AnyObject,
    error: *mut AnyObject,
) -> Option<()> {
    let main: Bool = msg_send![answers(frame, sel!(isMainFrame))?, isMainFrame];
    if main.as_bool() {
        return None;
    }
    let error = answers(error, sel!(localizedDescription))?;
    let domain: Option<Retained<NSString>> = msg_send![error, domain];
    let code: isize = msg_send![error, code];
    let domain = domain?.to_string();
    if [CANCELLED, INTERRUPTED].contains(&(domain.as_str(), code)) {
        return None;
    }
    let url: *mut AnyObject = msg_send![answers(request, sel!(URL))?, URL];
    let url: Option<Retained<NSString>> = msg_send![answers(url, sel!(absoluteString))?, absoluteString];
    let message: Option<Retained<NSString>> = msg_send![error, localizedDescription];
    let detail = serde_json::json!({
        "url": url?.to_string(),
        "domain": domain,
        "code": code,
        "message": message.map(|m| m.to_string()).unwrap_or_default(),
    });
    // To the page the frame's in: while the window's being made again (window::place_traffic_lights) there are two.
    let script = NSString::from_str(&format!("window.__badgerFrameFailed?.({detail})"));
    let webview = answers(webview, sel!(evaluateJavaScript:completionHandler:))?;
    let _: () = msg_send![webview, evaluateJavaScript: &*script, completionHandler: ptr::null_mut::<AnyObject>()];
    Some(())
}

/// `object`, if it's there and has `selector`.
unsafe fn answers<'a>(object: *mut AnyObject, selector: Sel) -> Option<&'a AnyObject> {
    let object = object.as_ref()?;
    let yes: Bool = msg_send![object, respondsToSelector: selector];
    yes.as_bool().then_some(object)
}
