//! Whether what is typed now would land in a password field.

use std::thread;
use std::time::{Duration, Instant};

use ::windows::Win32::Foundation::HWND;
use ::windows::Win32::UI::Accessibility::{
    IUIAutomationElement, UIA_DocumentControlTypeId, UIA_IsPasswordPropertyId,
    UIA_PaneControlTypeId, UIA_ValueIsReadOnlyPropertyId, UIA_WindowControlTypeId,
};
use ::windows::Win32::UI::WindowsAndMessaging::{
    ES_MULTILINE, ES_PASSWORD, GUITHREADINFO, GWL_STYLE, GetForegroundWindow, GetGUIThreadInfo,
    GetWindowLongW,
};

use super::browser;
use super::elements::class_of;
use super::uia::{self, Automation, Live};
use crate::bounded;
use crate::decide::{
    self, CHECK_LIMIT as LIMIT, Focus, Kind, NativeField, Need, Typing, secure_field,
};
use crate::note::note;
use crate::page_search::PageSearch;
use crate::protocol::{ErrorCode, HelperError};

/// How long to wait for something clearer than a page as a whole to have the keyboard.
const CLEARER_LIMIT: Duration = Duration::from_millis(1_500);

/// How long the look before a closing shortcut may take. The first search of a very long page needs
/// about half a second. When this does not settle the matter it comes on top of the full check, and
/// the app waits only so long for a key.
const CLOSE_LIMIT: Duration = Duration::from_millis(1_000);

/// A full wait at whose end still only a page as a whole had the keyboard.
pub struct Waited {
    at: Instant,
    front: isize,
    element: Live,
}

/// One look at what has the keyboard.
struct Look {
    focus: Focus,
    typing: Typing,
    takes_tab: bool,
    in_browser: bool,
    element: Option<IUIAutomationElement>,
}

/// What Windows itself says about the window that has the keyboard.
struct Keyboard {
    in_browser: bool,
    /// One of Windows' own text fields, with several lines.
    lines: bool,
}

fn look(automation: &Automation, keyboard: &Keyboard) -> Look {
    let seen = |focus, kind, read_only, in_browser, element| Look {
        focus,
        typing: decide::typing(focus, in_browser),
        takes_tab: decide::takes_tab(in_browser, kind, read_only, keyboard.lines),
        in_browser,
        element,
    };
    let element = match automation.focused() {
        Ok(element) => element,
        Err(error) => {
            // Success with nothing in it: no element has focus.
            let is_nothing = error.code().is_ok();
            let focus = if is_nothing {
                Focus::Vague
            } else {
                Focus::Silent
            };
            return seen(focus, Kind::Other, None, keyboard.in_browser, None);
        }
    };
    let control = uia::control(&element);
    let kind = if control == UIA_DocumentControlTypeId {
        Kind::Document
    } else if control == UIA_PaneControlTypeId || control == UIA_WindowControlTypeId {
        Kind::Area
    } else if uia::is_text_field(&element) {
        Kind::TextField
    } else {
        Kind::Other
    };
    let read_only = uia::flag(&element, UIA_ValueIsReadOnlyPropertyId);
    let focus = decide::focus_of(
        kind,
        uia::flag(&element, UIA_IsPasswordPropertyId),
        read_only,
        uia::native_window(&element).map_or(NativeField::Unknown, native_field),
    );
    let in_browser = keyboard.in_browser || uia::is_web(&element);
    seen(focus, kind, read_only, in_browser, Some(element))
}

/// The window that has the keyboard, which can be one inside the front window.
fn keyboard_window() -> Option<HWND> {
    let mut gui = GUITHREADINFO {
        cbSize: size_of::<GUITHREADINFO>() as u32,
        ..Default::default()
    };
    unsafe { GetGUIThreadInfo(0, &mut gui) }.ok()?;
    (!gui.hwndFocus.is_invalid()).then_some(gui.hwndFocus)
}

fn has_style(window: HWND, style: i32) -> bool {
    let styles = unsafe { GetWindowLongW(window, GWL_STYLE) };
    styles & style != 0
}

fn native_field(window: HWND) -> NativeField {
    decide::native_field(&class_of(window), has_style(window, ES_PASSWORD))
}

/// Whether a password field has the keyboard right now, as far as Windows or the app says.
pub fn is_password(automation: Option<&Automation>) -> bool {
    if keyboard_window().map(native_field) == Some(NativeField::Password) {
        return true;
    }
    automation.cloned().is_some_and(|automation| {
        bounded::within(LIMIT, move || {
            let element = automation.focused().ok()?;
            uia::flag(&element, UIA_IsPasswordPropertyId)
        })
        .flatten()
            == Some(true)
    })
}

/// Whether Space would press what has the keyboard, as far as the app says.
pub fn on_button(automation: Option<&Automation>, limit: Duration) -> bool {
    automation.cloned().is_some_and(|automation| {
        bounded::within(limit, move || {
            automation
                .focused()
                .is_ok_and(|element| uia::takes_press(&element))
        })
        .unwrap_or(false)
    })
}

/// Whether a browser engine draws the window in front or what has the keyboard.
pub fn in_page(automation: Option<&Automation>) -> bool {
    if in_browser() {
        return true;
    }
    automation.cloned().is_some_and(|automation| {
        bounded::within(LIMIT, move || {
            automation
                .focused()
                .is_ok_and(|element| uia::is_web(&element))
        })
        .unwrap_or(false)
    })
}

/// The same as far as Windows says: not for a page inside another app.
pub fn in_browser() -> bool {
    browser::is_browser(unsafe { GetForegroundWindow() })
        || keyboard_window().is_some_and(browser::is_browser)
}

/// Refuses while a password field has the keyboard, or when that cannot be found out. A browser is
/// asked anew each time: after every new page it first answers for the page as a whole, while a
/// password field in it may already have the keyboard. Only a scrolling key soon after a full wait
/// goes out without another one: that wait is handed in as `earlier` and answered for the next key.
/// Without `automation` only what Windows itself says about the field is known, which is enough
/// outside browsers.
pub fn check(
    automation: Option<&Automation>,
    need: Need,
    earlier: Option<Waited>,
) -> Result<Option<Waited>, HelperError> {
    let front = unsafe { GetForegroundWindow() }.0 as isize;
    let begun = Instant::now();
    let mut seen = ask(automation, front, need, earlier, LIMIT)?;
    let unclear = |step| {
        let took = begun.elapsed().as_millis();
        note(
            "typing",
            format_args!("no clear field after {step}, {took} ms"),
        );
    };
    if seen.typing == Typing::Unclear {
        unclear("the look");
    }
    if seen.typing == Typing::Moving
        && matches!(need, Need::Write | Need::WriteTab)
        && let (Some(automation), Some(waited)) = (automation, seen.waited.take())
    {
        let automation = automation.clone();
        // Apart from the wait before it, as the first search of a new page can take a second.
        seen = bounded::within(LIMIT, move || in_page_alone(&automation, front, &waited))
            .unwrap_or_default();
        if seen.typing == Typing::Unclear {
            unclear("the search of the page");
        }
    }
    seen.answer(need)
}

/// Whether a closing shortcut may go out at once: only a page as a whole has the keyboard, and no
/// page in the window has a password field that could have it instead, as far as the browser has
/// told by now. In every other case the
/// full `check` has to answer.
pub fn may_close_now(automation: Option<&Automation>) -> bool {
    let front = unsafe { GetForegroundWindow() }.0 as isize;
    automation.cloned().is_some_and(|automation| {
        bounded::within(CLOSE_LIMIT, move || {
            decide::may_close_now(
                keyboard_window().map(native_field),
                || {
                    let seen = look(&automation, &keyboard(front));
                    (seen.typing, seen.element)
                },
                |element| {
                    let Some(element) = element else {
                        return Typing::Unclear;
                    };
                    let first = Waited {
                        at: Instant::now(),
                        front,
                        element: Live::new(element),
                    };
                    in_page_alone(&automation, front, &first).typing
                },
            )
        })
        .unwrap_or(false)
    })
}

/// The same as `check`, between two lines of a text. Those need the same field again, so a page as
/// a whole will not do, and is not searched. Without an answer after `left` it is unclear.
pub fn check_again(
    automation: Option<&Automation>,
    need: Need,
    left: Duration,
) -> Result<(), HelperError> {
    let front = unsafe { GetForegroundWindow() }.0 as isize;
    ask(automation, front, need, None, LIMIT.min(left))?
        .answer(need)
        .map(drop)
}

/// What was found out about typing.
struct Asked {
    typing: Typing,
    takes_tab: bool,
    /// Given when only a page as a whole has the keyboard.
    waited: Option<Waited>,
}

/// Without an answer.
impl Default for Asked {
    fn default() -> Self {
        Asked {
            typing: Typing::Unclear,
            takes_tab: false,
            waited: None,
        }
    }
}

impl Asked {
    fn answer(self, need: Need) -> Result<Option<Waited>, HelperError> {
        match self.typing {
            Typing::Secure => Err(secure_field()),
            Typing::Allowed if need == Need::WriteTab && !self.takes_tab => Err(HelperError::new(
                ErrorCode::Unsupported,
                "A tab would move the keyboard to another field here, so nothing was typed.",
            )),
            Typing::Allowed => Ok(None),
            Typing::Moving if need == Need::Scroll => Ok(self.waited),
            // It can move the keyboard, so the next one waits again.
            Typing::Moving if need == Need::Move => Ok(None),
            Typing::Moving | Typing::Unclear => Err(HelperError::new(
                ErrorCode::InputFailed,
                "It is not clear which field has the keyboard, so nothing was typed.",
            )),
        }
    }
}

fn keyboard(front: isize) -> Keyboard {
    let window = keyboard_window();
    Keyboard {
        in_browser: browser::is_browser(HWND(front as _))
            || window.is_some_and(browser::is_browser),
        lines: window.is_some_and(|window| {
            native_field(window) == NativeField::Plain && has_style(window, ES_MULTILINE)
        }),
    }
}

fn ask(
    automation: Option<&Automation>,
    front: isize,
    need: Need,
    earlier: Option<Waited>,
    limit: Duration,
) -> Result<Asked, HelperError> {
    if keyboard_window().map(native_field) == Some(NativeField::Password) {
        return Err(secure_field());
    }
    let keyboard = keyboard(front);
    let Some(automation) = automation.cloned() else {
        return Ok(Asked {
            typing: decide::typing(Focus::Unasked, keyboard.in_browser),
            takes_tab: decide::takes_tab(keyboard.in_browser, Kind::Other, None, keyboard.lines),
            waited: None,
        });
    };
    Ok(bounded::within(limit, move || {
        wait_until_clear(&automation, front, &keyboard, need, earlier)
    })
    .unwrap_or_default())
}

/// Whether no page in the front window has a password field, as far as the browser tells.
pub fn no_password_near(automation: &Automation) -> bool {
    let front = unsafe { GetForegroundWindow() }.0 as isize;
    let automation = automation.clone();
    bounded::within(LIMIT, move || {
        search(&automation, front, PageSearch::is_clear)
    })
    .unwrap_or(false)
}

/// Whether the pages in `front` have no password field, by the rule `is_clear`.
fn search(automation: &Automation, front: isize, is_clear: fn(&PageSearch) -> bool) -> bool {
    let search = automation.search_pages(HWND(front as _));
    let is_clear = search.as_ref().is_some_and(is_clear);
    if !is_clear {
        note(
            "typing",
            format_args!("the page may have a password field: {search:?}"),
        );
    }
    is_clear
}

/// Whether it really is the page that has the keyboard, and not a field the browser has yet to
/// tell of. Looked at once more, as the search takes a while.
fn in_page_alone(automation: &Automation, front: isize, waited: &Waited) -> Asked {
    if !search(automation, front, PageSearch::is_clear_without_a_field) {
        return Asked::default();
    }
    let again = look(automation, &keyboard(front));
    let same_place = again
        .element
        .is_some_and(|now| automation.same(waited.element.get(), &now));
    if !same_place {
        note(
            "typing",
            format_args!("the keyboard is not where it was, now on {:?}", again.focus),
        );
    }
    Asked {
        typing: decide::typing_in_page(again.typing, same_place),
        takes_tab: again.takes_tab,
        waited: None,
    }
}

fn wait_until_clear(
    automation: &Automation,
    front: isize,
    keyboard: &Keyboard,
    need: Need,
    mut earlier: Option<Waited>,
) -> Asked {
    let deadline = Instant::now() + CLEARER_LIMIT;
    let mut asked = false;
    loop {
        let seen = look(automation, keyboard);
        // Only the first look can use it. It keeps its own time, so that a key held down for long
        // still gets a full wait now and then.
        if let (Some(waited), Some(element)) = (earlier.take(), &seen.element) {
            let same_place =
                waited.front == front && automation.same(waited.element.get(), element);
            if decide::may_skip_wait(need, seen.typing, waited.at.elapsed(), same_place) {
                return Asked {
                    typing: seen.typing,
                    takes_tab: seen.takes_tab,
                    waited: Some(waited),
                };
            }
        }
        // A page as a whole gets the same wait: a password field may show up behind it.
        let settled = matches!(seen.typing, Typing::Allowed | Typing::Secure);
        if settled || Instant::now() >= deadline {
            if seen.typing == Typing::Unclear {
                note(
                    "typing",
                    format_args!(
                        "the keyboard is on {:?}, element found: {}, in a browser: {}",
                        seen.focus,
                        seen.element.is_some(),
                        seen.in_browser
                    ),
                );
            }
            let waited = seen
                .element
                .filter(|_| seen.typing == Typing::Moving)
                .map(|element| Waited {
                    at: Instant::now(),
                    front,
                    element: Live::new(element),
                });
            return Asked {
                typing: seen.typing,
                takes_tab: seen.takes_tab,
                waited,
            };
        }
        if seen.in_browser && !asked {
            browser::ask(HWND(front as _));
            asked = true;
        }
        thread::sleep(Duration::from_millis(50));
    }
}
