//! Browsers and apps built on one: getting them to describe their page, and which page it is.

use std::thread;
use std::time::{Duration, Instant};

use ::windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
use ::windows::Win32::System::Variant::VARIANT;
use ::windows::Win32::UI::Accessibility::{
    AccessibleObjectFromWindow, IAccessible, IUIAutomationElement, NotifyWinEvent,
};
use ::windows::Win32::UI::WindowsAndMessaging::{
    CHILDID_SELF, EVENT_OBJECT_STATECHANGE, EnumChildWindows, GW_OWNER, GetForegroundWindow,
    GetWindow, OBJID_CLIENT, OBJID_WINDOW, SMTO_ABORTIFHUNG, SendMessageTimeoutW, WM_GETOBJECT,
};
use ::windows::core::{BOOL, Interface};

use super::elements::{Elements, START, class_of};
use super::uia::{self, Automation, Found};
use super::{window_list, windows};
use crate::bounded::{self, Step};
use crate::decide::silent_app;
use crate::filling::{self, Look};
use crate::note::note;
use crate::page::{Page, Seen};
use crate::protocol::{ErrorCode, HelperError};

/// The whole of `assist`: the app gives up on the helper after ten seconds.
const ASSIST_LIMIT: Duration = Duration::from_secs(9);
const VERIFY: Step = Step {
    doing: "checking which app it is",
    limit: Duration::from_millis(1_000),
};
const FRONT: Step = Step {
    doing: "finding the app's window",
    limit: Duration::from_millis(1_000),
};
/// A call that the browser does not answer can hold up the last look at its page.
const LAST_LOOK: Duration = Duration::from_millis(1_500);
// However slow the steps before it are, there is time left to look at the page.
const _: () = {
    let before = VERIFY.limit.as_millis()
        + START.limit.as_millis()
        + FRONT.limit.as_millis()
        + uia::RESPONDS_LIMIT.as_millis();
    assert!(before + LAST_LOOK.as_millis() + 1_000 <= ASSIST_LIMIT.as_millis());
};

const ADDRESS_LIMIT: Duration = Duration::from_millis(2_500);
/// After this long a question about the address counts as unanswered. It may be asked twice.
const ANSWER_LIMIT: Duration = Duration::from_millis(3_500);
/// For both together, as the app waits 5 s.
const BOTH_LIMIT: Duration = Duration::from_millis(4_300);
/// How long a window whose page is unclear is looked at again.
const CLEAR_LIMIT: Duration = Duration::from_millis(1_000);
/// How long Chromium may take to show a page it had hidden. It looks again after 16 ms.
const SHOW_LIMIT: Duration = Duration::from_millis(200);
/// Chrome's and Edge's address bar.
const ADDRESS_BAR: &str = "OmniboxViewViews";
/// The window inside a Chromium window that a page is drawn in.
const CHROMIUM_PAGE: &str = "Chrome_RenderWidgetHostHWND";
const FIREFOX_WINDOW: &str = "MozillaWindowClass";
/// Chromium takes a question about this object as a sign that somebody reads the screen.
const CHROMIUM_READER_CHECK: LPARAM = LPARAM(1);

pub fn is_chromium(window: HWND) -> bool {
    class_of(window).starts_with("Chrome_WidgetWin_")
}

/// Whether a browser engine draws the window: Chromium, an app built on it, or Firefox.
pub fn is_browser(window: HWND) -> bool {
    let class = class_of(window);
    class.starts_with("Chrome_") || class.starts_with("Mozilla")
}

/// The topmost pages of a window, side panels included. Each element comes with its container.
fn pages<'a>(
    elements: &[(Option<usize>, &'a IUIAutomationElement)],
) -> Vec<&'a IUIAutomationElement> {
    let is_inside_page = |mut above: Option<usize>| {
        while let Some(at) = above {
            if uia::is_page(elements[at].1) {
                return true;
            }
            above = elements[at].0;
        }
        false
    };
    elements
        .iter()
        .filter(|(parent, element)| uia::is_page(element) && !is_inside_page(*parent))
        .map(|(_, element)| *element)
        .collect()
}

/// What the elements of a window say about its page: the address each page's document gives, and
/// what the address bar shows. The bar is never an answer by itself: it is shortened and may hold
/// what somebody is typing. What belongs to another process than `pid` is not read, and counts as
/// a page that gave none.
pub fn look_among(
    automation: &Automation,
    elements: &[(Option<usize>, &IUIAutomationElement)],
    pid: u32,
) -> Seen {
    let documents = pages(elements)
        .into_iter()
        .map(|page| {
            (uia::process(page) == pid)
                .then(|| automation.document_address(page))
                .flatten()
        })
        .collect();
    let bar = elements
        .iter()
        .map(|(_, element)| *element)
        .find(|element| uia::process(element) == pid && uia::class(element) == ADDRESS_BAR)
        .filter(|bar| !uia::has_focus(bar))
        .and_then(|bar| automation.value(bar));
    Seen {
        documents,
        bar,
        ..Seen::default()
    }
}

/// The window without what is inside its pages, and whether that is all of it.
fn frame_of_browser(
    automation: &Automation,
    window: HWND,
    deadline: Instant,
) -> (Vec<Found>, bool) {
    automation
        .window(window)
        .map(|root| automation.by_levels(&root, deadline, |element| !uia::is_page(element)))
        .unwrap_or_default()
}

fn borrowed(found: &[Found]) -> Vec<(Option<usize>, &IUIAutomationElement)> {
    found
        .iter()
        .map(|found| (found.parent, &found.element))
        .collect()
}

/// Whether a browser engine draws a page in the window, or may do so at any moment. Chromium takes
/// the page's place away while it hides the page, so its main windows always count.
fn draws_page(window: HWND) -> bool {
    let is_main = || unsafe { GetWindow(window, GW_OWNER) }.map_or(true, |it| it.is_invalid());
    has_page_area(window) || is_chromium(window) && is_main()
}

/// Whether the window has a place for a page now, described or not.
fn has_page_area(window: HWND) -> bool {
    unsafe extern "system" fn look(child: HWND, found: LPARAM) -> BOOL {
        let is_page = class_of(child) == CHROMIUM_PAGE;
        if is_page {
            *unsafe { &mut *(found.0 as *mut bool) } = true;
        }
        BOOL::from(!is_page)
    }
    let mut found = class_of(window) == FIREFOX_WINDOW;
    unsafe {
        let _ = EnumChildWindows(
            Some(window),
            Some(look),
            LPARAM(&mut found as *mut bool as isize),
        );
    }
    found
}

/// What the window says about its page now. Two looks at a page that is just changing may differ,
/// and then it gave no address.
fn look(automation: &Automation, window: HWND, pid: u32, deadline: Instant) -> Seen {
    let (found, complete) = frame_of_browser(automation, window, deadline);
    let elements = borrowed(&found);
    let mut seen = look_among(automation, &elements, pid);
    if look_among(automation, &elements, pid).documents != seen.documents {
        seen.documents = vec![None];
    }
    Seen {
        complete,
        draws_page: draws_page(window),
        ..seen
    }
}

/// The address of the page in exactly this window of the process, or in its front window, or
/// nothing when it has no page. A browser that is busy for a moment is asked once more. All of it
/// is done under a time limit: the app gives up on a helper that does not answer.
pub fn page_address(
    automation: &Automation,
    window: Option<HWND>,
    pid: u32,
    app_id: &str,
) -> Result<Option<String>, HelperError> {
    let handle = window.map(|window| window.0 as isize);
    let begun = Instant::now();
    let ask_once = || {
        let left = BOTH_LIMIT.saturating_sub(begun.elapsed()).min(ANSWER_LIMIT);
        let (automation, app_id) = (automation.clone(), app_id.to_owned());
        bounded::within(left, move || {
            windows::verify_process(pid, &app_id)?;
            let window = match handle {
                Some(handle) => HWND(handle as _),
                None => window_list::front_window(pid)?,
            };
            address_now(&automation, window, pid)
        })
        .unwrap_or_else(|| {
            Err(HelperError::new(
                ErrorCode::CaptureFailed,
                "The page's address did not come in time.",
            ))
        })
    };
    match ask_once() {
        Err(error) if error.code == ErrorCode::CaptureFailed => ask_once(),
        answer => answer,
    }
}

/// A page that is loading gets a moment to become clear.
fn address_now(
    automation: &Automation,
    window: HWND,
    pid: u32,
) -> Result<Option<String>, HelperError> {
    let start = Instant::now();
    if !window_list::belongs(window, pid) {
        return Err(window_list::closed());
    }
    if !uia::responds(window) {
        return Err(silent_app());
    }
    let mut asked = false;
    let page = loop {
        let seen = look(automation, window, pid, start + ADDRESS_LIMIT);
        let page = seen.page();
        // A window that has closed becomes no clearer.
        let is_over = start.elapsed() >= CLEAR_LIMIT || !window_list::belongs(window, pid);
        if page != Page::Unclear || is_over {
            break page;
        }
        if seen.documents.is_empty() && !asked {
            ask(window);
            asked = true;
        }
        thread::sleep(Duration::from_millis(100));
    };
    // It may have closed while it was read.
    if !window_list::belongs(window, pid) {
        return Err(window_list::closed());
    }
    match page {
        Page::At(address) => Ok(Some(address)),
        Page::None => Ok(None),
        Page::Unclear => Err(HelperError::new(
            ErrorCode::Unsupported,
            "Which page this window shows cannot be told now.",
        )),
    }
}

/// Has Chromium check again what covers the window, when it hides the page.
///
/// It hides the page of a window that others cover, and a hidden page describes nothing. It looks
/// again when a window moves, changes its state or comes to the front, but not when only the order
/// of the windows changes. One that is raised a moment after it was announced as the front window
/// can so stay hidden in plain sight until something else happens. This tells it, without touching
/// the window, that its state may have changed. A window that is still covered stays hidden.
///
/// Answers whether there was a reason to tell it.
pub fn look_again(window: HWND) -> bool {
    if !is_chromium(window) || has_page_area(window) {
        return false;
    }
    let (object, child) = (OBJID_WINDOW.0, CHILDID_SELF as i32);
    unsafe { NotifyWinEvent(EVENT_OBJECT_STATECHANGE, window, object, child) };
    true
}

/// Has it look again, and gives the page a moment to show.
fn uncover(window: HWND) {
    let start = Instant::now();
    if look_again(window) {
        while !has_page_area(window) && start.elapsed() < SHOW_LIMIT {
            thread::sleep(Duration::from_millis(10));
        }
    }
}

/// Asks Chromium for its page elements the way a screen reader does.
pub fn ask(window: HWND) {
    uncover(window);
    unsafe extern "system" fn collect(child: HWND, list: LPARAM) -> BOOL {
        unsafe { &mut *(list.0 as *mut Vec<HWND>) }.push(child);
        BOOL(1)
    }
    let mut windows = vec![window];
    unsafe {
        let _ = EnumChildWindows(
            Some(window),
            Some(collect),
            LPARAM(&mut windows as *mut Vec<HWND> as isize),
        );
    }
    for window in windows {
        if !class_of(window).starts_with("Chrome_") {
            continue;
        }
        unsafe {
            let _ = SendMessageTimeoutW(
                window,
                WM_GETOBJECT,
                WPARAM(0),
                CHROMIUM_READER_CHECK,
                SMTO_ABORTIFHUNG,
                500,
                None,
            );
            // Newer versions also wait for somebody to ask for a name.
            let mut object = std::ptr::null_mut();
            if AccessibleObjectFromWindow(
                window,
                OBJID_CLIENT.0 as u32,
                &IAccessible::IID,
                &mut object,
            )
            .is_ok()
                && !object.is_null()
            {
                let _ = IAccessible::from_raw(object).get_accName(&VARIANT::from(0i32));
            }
        }
    }
}

/// Asks a Chromium app to describe its page, and answers whether it does.
///
/// `on: false` is answered with false: Windows gives no way to take the request back. The helper
/// asks no more, and Chromium stops by itself when nobody reads it.
pub fn assist(
    elements: &mut Elements,
    pid: u32,
    app_id: String,
    on: bool,
) -> Result<bool, HelperError> {
    let answer = describe(elements, pid, app_id, on);
    if let Err(error) = &answer {
        tell(&error.message);
    }
    answer
}

fn tell(what: &str) {
    note("assist", what);
}

fn describe(
    elements: &mut Elements,
    pid: u32,
    app_id: String,
    on: bool,
) -> Result<bool, HelperError> {
    let until = Instant::now() + ASSIST_LIMIT;
    VERIFY.run(move || windows::verify_process(pid, &app_id))??;
    let automation = elements.automation()?;
    let handle = FRONT.run(move || window_list::front_window(pid).map(|it| it.0 as isize))??;
    let window = HWND(handle as _);
    if !on || !is_chromium(window) {
        return Ok(false);
    }
    if !uia::responds(window) {
        return Err(silent_app());
    }
    let left = until.saturating_duration_since(Instant::now());
    let limit = filling::LIMIT.min(left.saturating_sub(LAST_LOOK));
    let filled = bounded::within(limit + LAST_LOOK, move || {
        let mut window = Described {
            automation: &automation,
            window: HWND(handle as _),
            start: Instant::now(),
        };
        filling::wait(&mut window, limit)
    });
    // The answer has no place for a reason.
    let how = filled.map_or("not readable, a call was not answered".into(), |it| {
        it.to_string()
    });
    let (front, area) = (
        unsafe { GetForegroundWindow() } == window,
        has_page_area(window),
    );
    tell(&format!("{how}; front {front}, page area {area}"));
    Ok(filled.is_some_and(|filled| filled.readable))
}

struct Described<'a> {
    automation: &'a Automation,
    window: HWND,
    start: Instant,
}

impl filling::Browser for Described<'_> {
    fn now(&self) -> Duration {
        self.start.elapsed()
    }

    fn ask(&mut self) {
        ask(self.window);
    }

    fn look(&mut self, until: Duration) -> Look {
        let deadline = self.start + until;
        let (frame, mut whole) = frame_of_browser(self.automation, self.window, deadline);
        let until = deadline.min(Instant::now() + Duration::from_millis(400));
        let elements = borrowed(&frame);
        let sizes: Vec<usize> = pages(&elements)
            .into_iter()
            .map(|root| {
                let (found, all) = self.automation.by_levels(root, until, |_| true);
                whole &= all;
                found.len()
            })
            .collect();
        Look::of(frame.len() - sizes.len(), &sizes, whole)
    }

    fn rest(&mut self, pause: Duration) {
        thread::sleep(pause);
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use ::windows::Win32::UI::Accessibility::{HWINEVENTHOOK, SetWinEventHook, UnhookWinEvent};
    use ::windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, RegisterClassW, WINDOW_STYLE, WINEVENT_INCONTEXT,
        WNDCLASSW, WS_CHILD, WS_OVERLAPPED,
    };
    use ::windows::core::{HSTRING, PCWSTR};

    use super::*;

    fn new_window(class: &str, style: WINDOW_STYLE, above: Option<HWND>) -> HWND {
        unsafe extern "system" fn answer(
            window: HWND,
            message: u32,
            w: WPARAM,
            l: LPARAM,
        ) -> ::windows::Win32::Foundation::LRESULT {
            unsafe { DefWindowProcW(window, message, w, l) }
        }
        let class = HSTRING::from(class);
        let kind = WNDCLASSW {
            lpfnWndProc: Some(answer),
            lpszClassName: PCWSTR(class.as_ptr()),
            ..Default::default()
        };
        // One at a time: Wine finds a class taken before the thread making it is done.
        static MAKING: Mutex<()> = Mutex::new(());
        {
            let _making = MAKING.lock();
            // Fails for a class another test has made already.
            unsafe { RegisterClassW(&kind) };
        }
        unsafe {
            CreateWindowExW(
                Default::default(),
                &class,
                None,
                style,
                0,
                0,
                10,
                10,
                above,
                None,
                None,
                None,
            )
        }
        .unwrap()
    }

    #[test]
    fn a_browser_window_whose_page_is_hidden_is_never_one_without_a_page() {
        let browser = new_window("Chrome_WidgetWin_1", WS_OVERLAPPED, None);
        assert!(!has_page_area(browser));
        assert!(draws_page(browser));
        // Its own dialogs, and windows of other apps.
        let dialog = new_window("Chrome_WidgetWin_1", WS_OVERLAPPED, Some(browser));
        assert!(!draws_page(dialog));
        assert!(!draws_page(new_window("Editor", WS_OVERLAPPED, None)));
        new_window(CHROMIUM_PAGE, WS_CHILD, Some(dialog));
        assert!(draws_page(dialog));
    }

    #[test]
    fn a_browser_is_told_to_look_again_only_while_it_hides_its_page() {
        static TOLD: AtomicUsize = AtomicUsize::new(0);
        unsafe extern "system" fn hear(
            _: HWINEVENTHOOK,
            _: u32,
            window: HWND,
            object: i32,
            _: i32,
            _: u32,
            _: u32,
        ) {
            if object == OBJID_WINDOW.0 && is_chromium(window) {
                TOLD.fetch_add(1, Ordering::Relaxed);
            }
        }
        let thread = unsafe { ::windows::Win32::System::Threading::GetCurrentThreadId() };
        let module =
            unsafe { ::windows::Win32::System::LibraryLoader::GetModuleHandleW(None) }.unwrap();
        let state = EVENT_OBJECT_STATECHANGE;
        let hook = unsafe {
            SetWinEventHook(
                state,
                state,
                Some(module),
                Some(hear),
                std::process::id(),
                thread,
                WINEVENT_INCONTEXT,
            )
        };
        assert!(!hook.is_invalid());
        let browser = new_window("Chrome_WidgetWin_1", WS_OVERLAPPED, None);
        ask(new_window("Editor", WS_OVERLAPPED, None));
        assert_eq!(TOLD.load(Ordering::Relaxed), 0);
        ask(browser);
        assert_eq!(TOLD.load(Ordering::Relaxed), 1);
        new_window(CHROMIUM_PAGE, WS_CHILD, Some(browser));
        ask(browser);
        assert_eq!(TOLD.load(Ordering::Relaxed), 1);
        let _ = unsafe { UnhookWinEvent(hook) };
    }
}
