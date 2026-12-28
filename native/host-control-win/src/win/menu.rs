//! Choosing from an app's menu bar by the names on it.

use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use ::windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
use ::windows::Win32::UI::Accessibility::*;
use ::windows::Win32::UI::WindowsAndMessaging::{PostMessageW, WM_CANCELMODE};
use ::windows::core::Result as WindowsResult;

use super::act::{allowed, app_error, press};
use super::elements::popups_of;
use super::uia::{self, Automation, Live};
use super::{window_list, windows};
use crate::bounded;
use crate::decide::{gave_up, menu_item, not_found, only_in_front, outcome_unknown, stopped};
use crate::hands::Role;
use crate::permit::Permit;
use crate::protocol::{ErrorCode, HelperError};

const WALK_LIMIT: Duration = Duration::from_millis(5_000);
/// How long a menu may take to open. The first one of an app can take far longer than the rest.
const OPEN_LIMIT: Duration = Duration::from_millis(3_000);
/// A menu that shows nothing for this long and says it is closed is opened once more: it closes by
/// itself when its window only just came to the front.
const REOPEN_AFTER: Duration = Duration::from_millis(1_000);
/// Choosing an item that opens a dialog may only return once the dialog closes.
const CHOOSE_LIMIT: Duration = Duration::from_millis(2_000);
const CLOSE_LIMIT: Duration = Duration::from_millis(500);

fn failed(message: &str) -> HelperError {
    HelperError::new(ErrorCode::InputFailed, message)
}

fn menu_left_open() -> HelperError {
    outcome_unknown(
        "The app did not show that menu in time. The menu item was not chosen, but a menu may be open.",
    )
}

/// The items whose menus were opened on the way, shared with the thread that opens them so that
/// they can be closed when it hangs.
type Opened = Arc<Mutex<Vec<Live>>>;

pub fn choose(
    automation: &Automation,
    pid: u32,
    path: Vec<String>,
    permit: &Permit,
) -> Result<(), HelperError> {
    let window = window_list::front_window(pid)?;
    if !uia::responds(window) {
        return Err(failed("The app did not answer in time. It may be busy."));
    }
    if !permit.begin() {
        return Err(stopped());
    }
    // Menus of a window that is not in front close again at once.
    windows::bring_to_front(window);
    // Its own step, as that has begun the whole operation.
    choose_in(automation, window, pid, path, &permit.step()).map_err(only_in_front)
}

/// `permit` has begun only when a menu was opened.
fn choose_in(
    automation: &Automation,
    window: HWND,
    pid: u32,
    path: Vec<String>,
    permit: &Permit,
) -> Result<(), HelperError> {
    let opened = Opened::default();
    let walked = {
        let (worker, handle) = (automation.clone(), window.0 as isize);
        let (opened, permit) = (opened.clone(), permit.clone());
        bounded::within(WALK_LIMIT, move || {
            let found = walk(&worker, HWND(handle as _), pid, &path, &opened, &permit);
            // The caller may have given up while a menu was still opening.
            if !permit.holds() {
                close(&opened);
            }
            found.map(Live::new)
        })
    };
    let item = match walked {
        Some(Ok(item)) => item,
        Some(Err(error)) => {
            close_soon(&opened, window);
            return Err(error);
        }
        None => {
            let begun = permit.withdraw();
            close_soon(&opened, window);
            return Err(if begun {
                menu_left_open()
            } else {
                failed("The app did not answer in time. Nothing was done.")
            });
        }
    };
    // Its own step, as opening the menus has begun the whole operation.
    let choosing = permit.step();
    let worker = choosing.clone();
    let chosen = bounded::within(CHOOSE_LIMIT, move || {
        press(item.get(), Role::MenuItem, &worker)
    });
    match chosen {
        Some(Ok(())) => Ok(()),
        Some(Err(error)) => {
            close_soon(&opened, window);
            Err(app_error(&error, &choosing))
        }
        // Still inside the item. It may have opened a dialog, or the app may hang.
        None => {
            let error = gave_up(&choosing);
            close_soon(&opened, window);
            Err(error)
        }
    }
}

/// Closes the menus without waiting long for an app that hangs.
fn close_soon(opened: &Opened, window: HWND) {
    if opened.lock().is_ok_and(|opened| opened.is_empty()) {
        return;
    }
    let opened = opened.clone();
    bounded::within(CLOSE_LIMIT, move || close(&opened));
    // Ends the menu loop of a classic app that did not take the above.
    let _ = unsafe { PostMessageW(Some(window), WM_CANCELMODE, WPARAM(0), LPARAM(0)) };
}

/// Opens each menu on the way and answers the last item, not chosen yet.
fn walk(
    automation: &Automation,
    window: HWND,
    pid: u32,
    path: &[String],
    opened: &Opened,
    permit: &Permit,
) -> Result<IUIAutomationElement, HelperError> {
    let mut items = bar_items(automation, window, pid);
    if items.is_empty() {
        return Err(not_found("This app has no menu bar."));
    }
    for (step, wanted) in path.iter().enumerate() {
        let names: Vec<String> = items.iter().map(uia::name).collect();
        let at = menu_item(&names, wanted)
            .ok_or_else(|| not_found("The menu bar has no item with that name."))?;
        let item = items.swap_remove(at);
        if !uia::is(&item, UIA_IsEnabledPropertyId) {
            return Err(HelperError::new(
                ErrorCode::Unsupported,
                "That menu item is disabled now.",
            ));
        }
        if step + 1 == path.len() {
            return Ok(item);
        }
        let before = popups_of(window, pid);
        // Before it opens, as that call may be the one that hangs.
        if let Ok(mut opened) = opened.lock() {
            opened.push(Live::new(item.clone()));
        }
        let opening = permit.step();
        open(&item, &opening).map_err(|error| app_error(&error, &opening))?;
        items = opened_items(automation, &item, window, pid, &before, permit);
        if items.is_empty() {
            return Err(menu_left_open());
        }
    }
    Err(not_found("The menu bar has no item with that name."))
}

fn open(item: &IUIAutomationElement, permit: &Permit) -> WindowsResult<()> {
    if uia::is(item, UIA_IsExpandCollapsePatternAvailablePropertyId) {
        let pattern: IUIAutomationExpandCollapsePattern =
            unsafe { item.GetCurrentPatternAs(UIA_ExpandCollapsePatternId) }?;
        allowed(permit)?;
        return unsafe { pattern.Expand() };
    }
    press(item, Role::MenuItem, permit)
}

fn is_closed(item: &IUIAutomationElement) -> bool {
    unsafe {
        item.GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(UIA_ExpandCollapsePatternId)
            .and_then(|pattern| pattern.CurrentExpandCollapseState())
            .is_ok_and(|state| state == ExpandCollapseState_Collapsed)
    }
}

fn close(opened: &Opened) {
    // Not held during the calls below, which can hang.
    let opened = opened
        .lock()
        .map(|opened| opened.clone())
        .unwrap_or_default();
    for item in opened.iter().rev() {
        unsafe {
            if let Ok(pattern) = item
                .get()
                .GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(
                    UIA_ExpandCollapsePatternId,
                )
            {
                let _ = pattern.Collapse();
            }
        }
    }
}

/// The top items of the window's own menu bars, not of one drawn by a page inside it.
fn bar_items(automation: &Automation, window: HWND, pid: u32) -> Vec<IUIAutomationElement> {
    let Ok(root) = automation.window(window) else {
        return Vec::new();
    };
    let deadline = Instant::now() + Duration::from_millis(2_500);
    let (found, _) = automation.by_levels(&root, deadline, |element| {
        let kind = uia::control(element);
        kind != UIA_DocumentControlTypeId
            // The title bar's menu holds Move and Close, which are not the app's.
            && kind != UIA_TitleBarControlTypeId
            && kind != UIA_MenuItemControlTypeId
    });
    let is_in_bar = |mut above: Option<usize>| {
        while let Some(at) = above {
            if uia::control(&found[at].element) == UIA_MenuBarControlTypeId {
                return true;
            }
            above = found[at].parent;
        }
        false
    };
    // Electron calls the names on its menu bar buttons.
    let is_item = |element: &IUIAutomationElement| {
        let kind = uia::control(element);
        uia::process(element) == pid
            && (kind == UIA_MenuItemControlTypeId || kind == UIA_ButtonControlTypeId)
    };
    found
        .iter()
        .filter(|found| is_item(&found.element) && is_in_bar(found.parent))
        .map(|found| found.element.clone())
        .collect()
}

/// The items of the menu that `item` opened: below it, or in a window of their own.
fn opened_items(
    automation: &Automation,
    item: &IUIAutomationElement,
    window: HWND,
    pid: u32,
    before: &[HWND],
    permit: &Permit,
) -> Vec<IUIAutomationElement> {
    let start = Instant::now();
    let deadline = start + OPEN_LIMIT;
    let mut reopened = false;
    let items_in = |root: &IUIAutomationElement| -> Vec<IUIAutomationElement> {
        let own_level =
            |element: &IUIAutomationElement| uia::control(element) != UIA_MenuItemControlTypeId;
        automation
            .by_levels(root, deadline, own_level)
            .0
            .into_iter()
            .skip(1)
            .map(|found| found.element)
            .filter(|element| {
                uia::process(element) == pid && uia::control(element) == UIA_MenuItemControlTypeId
            })
            .collect()
    };
    loop {
        let mut items = items_in(item);
        for popup in popups_of(window, pid) {
            if items.is_empty()
                && !before.contains(&popup)
                && let Ok(root) = automation.window(popup)
            {
                items = items_in(&root);
            }
        }
        if !items.is_empty() || Instant::now() >= deadline {
            return items;
        }
        if !reopened && start.elapsed() >= REOPEN_AFTER {
            reopened = true;
            if is_closed(item) {
                // Whether it opens shows in the items.
                let _ = open(item, &permit.step());
            }
        }
        thread::sleep(Duration::from_millis(40));
    }
}
