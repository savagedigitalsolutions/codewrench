//! The desktop authorizes a process. Bind that approval to the current foreground window
//! and a live UIA element. Never retarget a write by searching for matching text.
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::thread;
use std::time::{Duration, Instant};

use ::windows::Win32::Foundation::HWND;
use ::windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance};
use ::windows::Win32::System::Variant::VT_BOOL;
use ::windows::Win32::UI::Accessibility::{
    CUIAutomation8, IUIAutomation, IUIAutomation2, IUIAutomationElement,
    IUIAutomationFocusChangedEventHandler, IUIAutomationFocusChangedEventHandler_Impl,
    IUIAutomationValuePattern, UIA_DocumentControlTypeId, UIA_EditControlTypeId,
    UIA_IsPasswordPropertyId, UIA_ValuePatternId,
};
use ::windows::Win32::UI::WindowsAndMessaging::{
    GA_ROOT, GUITHREADINFO, GetAncestor, GetForegroundWindow, GetGUIThreadInfo, IsChild,
};
use ::windows::core::{BSTR, GUID, Interface, Ref, implement};

use super::act::{POLL, READBACK_LIMIT};
use super::{browser, windows};
use crate::decide::{action_error, secure_field, stopped};
use crate::permit::Permit;
use crate::protocol::{
    ErrorCode, FieldText, HelperError, MAX_FIELD_UNITS, WindowInfo, checked_replace,
};

pub fn stale() -> HelperError {
    HelperError::new(
        ErrorCode::PermissionDenied,
        "The focused target could not be verified.",
    )
}

fn unsupported(_: ::windows::core::Error) -> HelperError {
    HelperError::new(
        ErrorCode::Unsupported,
        "UI Automation could not verify an editable field.",
    )
}

pub fn is_front(window: HWND) -> bool {
    windows::is_app_window(window) && unsafe { GetForegroundWindow() } == window
}

pub fn is_in_front(pid: u32, app_id: &str) -> bool {
    foreground(unsafe { GetForegroundWindow() }, pid, app_id).is_ok()
}

fn foreground(hwnd: HWND, pid: u32, app_id: &str) -> Result<(), HelperError> {
    windows::verify_process(pid, app_id)?;
    if hwnd.is_invalid() || windows::pid_of(hwnd) != pid || !is_front(hwnd) {
        return Err(stale());
    }
    Ok(())
}

pub fn activate(pid: u32, app_id: &str, permit: &Permit) -> Result<WindowInfo, HelperError> {
    windows::verify_process(pid, app_id)?;
    let current = unsafe { GetForegroundWindow() };
    let window = if windows::pid_of(current) == pid && windows::is_app_window(current) {
        current
    } else {
        let mut candidates = windows::activation_windows()
            .map_err(|_| stale())?
            .into_iter()
            .filter(|&w| windows::pid_of(w) == pid);
        let window = candidates.next().ok_or_else(stale)?;
        if candidates.next().is_some() {
            return Err(stale());
        }
        windows::verify_process(pid, app_id)?;
        if windows::pid_of(window) != pid {
            return Err(stale());
        }
        if !permit.begin() {
            return Err(stopped());
        }
        windows::bring_to_front(window);
        window
    };
    foreground(window, pid, app_id)?;
    let info = windows::window_info(window);
    if info
        .app
        .as_ref()
        .is_none_or(|app| app.pid != pid || app.id != app_id)
        || info.elevated != Some(false)
    {
        return Err(stale());
    }
    foreground(window, pid, app_id)?;
    Ok(info)
}

/// How long a browser gets to say which field of its page has the keyboard. It first answers for
/// the page as a whole.
const FIELD_LIMIT: Duration = Duration::from_millis(1_500);
/// So often a field is bound anew when the browser describes it as another element meanwhile.
const MAX_BINDINGS: usize = 4;

/// How long the listener runs before a field is bound: starting it can itself make an app say
/// where its focus is.
const LISTENER_SETTLES: Duration = Duration::from_millis(100);

// Comparing the focused element with the field cannot detect a trip away and back. An app may
// also repeat that the field has the focus, which is no trip.
#[implement(IUIAutomationFocusChangedEventHandler)]
struct FocusListener {
    automation: IUIAutomation,
    field: IUIAutomationElement,
    changed: Arc<AtomicBool>,
}

impl IUIAutomationFocusChangedEventHandler_Impl for FocusListener_Impl {
    fn HandleFocusChangedEvent(
        &self,
        focused: Ref<IUIAutomationElement>,
    ) -> ::windows::core::Result<()> {
        let same = focused.as_ref().is_some_and(|focused| {
            unsafe { self.automation.CompareElements(focused, &self.field) }
                .is_ok_and(|same| same.as_bool())
        });
        if !same {
            self.changed.store(true, Ordering::Release);
        }
        Ok(())
    }
}

pub struct Field {
    pid: u32,
    app_id: String,
    target: String,
    window: HWND,
    focus: HWND,
    automation: IUIAutomation,
    element: IUIAutomationElement,
    listener: IUIAutomationFocusChangedEventHandler,
    changed: Arc<AtomicBool>,
}

impl Drop for Field {
    fn drop(&mut self) {
        unsafe {
            let _ = self
                .automation
                .RemoveFocusChangedEventHandler(&self.listener);
        }
    }
}

/// Refusals name the check that failed, never anything that is on the screen.
fn refused(message: &str) -> HelperError {
    HelperError::new(ErrorCode::PermissionDenied, message)
}

/// Whether the window `host`, which draws a field, has the keyboard, which Windows gives to
/// `focus`. A browser keeps it on its outer window while the page is drawn by one inside that.
fn has_keyboard(host: HWND, focus: HWND) -> bool {
    host == focus || unsafe { IsChild(focus, host).as_bool() || IsChild(host, focus).as_bool() }
}

fn native_focus(window: HWND, pid: u32) -> Result<HWND, HelperError> {
    let mut gui = GUITHREADINFO {
        cbSize: size_of::<GUITHREADINFO>() as u32,
        ..Default::default()
    };
    unsafe {
        GetGUIThreadInfo(0, &mut gui).map_err(|_| stale())?;
        if gui.hwndActive != window
            || gui.hwndFocus.is_invalid()
            || GetAncestor(gui.hwndFocus, GA_ROOT) != window
            || windows::pid_of(gui.hwndFocus) != pid
        {
            return Err(refused("The app's window does not have the keyboard."));
        }
    }
    Ok(gui.hwndFocus)
}

/// What has the keyboard. In a browser that is the field, once the page is described.
fn focused_element(
    automation: &IUIAutomation,
    window: HWND,
    deadline: Instant,
) -> Result<IUIAutomationElement, HelperError> {
    let focused = || unsafe { automation.GetFocusedElement() }.map_err(unsupported);
    if !browser::is_browser(window) {
        return focused();
    }
    browser::ask(window);
    loop {
        let element = focused();
        let is_field = element.as_ref().is_ok_and(|element| {
            unsafe { element.CurrentControlType() }.is_ok_and(|kind| kind == UIA_EditControlTypeId)
        });
        if is_field || Instant::now() >= deadline {
            return element;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Automation reads a missing answer as no password. This wants the app's own no.
fn refuse_password(element: &IUIAutomationElement) -> Result<(), HelperError> {
    let password = unsafe { element.GetCurrentPropertyValueEx(UIA_IsPasswordPropertyId, true) }
        .map_err(unsupported)?;
    if password.vt() != VT_BOOL || bool::try_from(&password).map_err(unsupported)? {
        return Err(secure_field());
    }
    Ok(())
}

fn value(pattern: &IUIAutomationValuePattern) -> Result<String, HelperError> {
    let value = unsafe { pattern.CurrentValue() }.map_err(unsupported)?;
    if value.len() > MAX_FIELD_UNITS || value.contains(&0) {
        return Err(stale());
    }
    String::from_utf16(&value).map_err(|_| stale())
}

impl Field {
    pub fn matches_process(&self, pid: u32, app_id: &str) -> bool {
        self.pid == pid && self.app_id == app_id
    }

    pub fn focused(pid: u32, app_id: String) -> Result<Self, HelperError> {
        let deadline = Instant::now() + FIELD_LIMIT;
        for _ in 0..MAX_BINDINGS {
            let field = Self::bind(pid, app_id.clone(), deadline)?;
            if field.has_focus()? {
                return Ok(field);
            }
        }
        Err(refused("The keyboard does not stay in one field."))
    }

    fn has_focus(&self) -> Result<bool, HelperError> {
        unsafe {
            let focused = self.automation.GetFocusedElement().map_err(unsupported)?;
            self.automation.CompareElements(&focused, &self.element)
        }
        .map(|same| same.as_bool())
        .map_err(unsupported)
    }

    fn bind(pid: u32, app_id: String, deadline: Instant) -> Result<Self, HelperError> {
        let window = unsafe { GetForegroundWindow() };
        foreground(window, pid, &app_id)?;
        let focus = native_focus(window, pid)?;
        let automation: IUIAutomation2 =
            unsafe { CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER) }
                .map_err(unsupported)?;
        // Windows would otherwise give the field the focus again for each write, and an app that
        // tells of it as a move would end this binding.
        unsafe { automation.SetAutoSetFocus(false) }.map_err(unsupported)?;
        let automation: IUIAutomation = automation.cast().map_err(unsupported)?;
        let changed = Arc::new(AtomicBool::new(false));
        let target = format!("{:032x}", GUID::new().map_err(unsupported)?.to_u128());
        let element = focused_element(&automation, window, deadline)?;
        let listener = FocusListener {
            automation: automation.clone(),
            field: element.clone(),
            changed: changed.clone(),
        }
        .into();
        unsafe { automation.AddFocusChangedEventHandler(None, &listener) }.map_err(unsupported)?;
        // Nothing was read yet, and every use of the field first checks that it has the focus.
        std::thread::sleep(LISTENER_SETTLES);
        changed.store(false, Ordering::Release);
        Ok(Self {
            pid,
            app_id,
            target,
            window,
            focus,
            automation,
            element,
            listener,
            changed,
        })
    }

    fn check_focus(&self) -> Result<(), HelperError> {
        foreground(self.window, self.pid, &self.app_id)?;
        if native_focus(self.window, self.pid)? != self.focus {
            return Err(refused("The keyboard moved to another part of the window."));
        }
        if self.changed.load(Ordering::Acquire) {
            return Err(refused("The keyboard left the field."));
        }
        Ok(())
    }

    fn pattern(&self) -> Result<IUIAutomationValuePattern, HelperError> {
        self.check_focus()?;
        unsafe {
            let element = self.automation.GetFocusedElement().map_err(unsupported)?;
            let control = element.CurrentControlType().map_err(unsupported)?;
            // Editors with formatting call their text a document. A page is one too, but read-only,
            // which is refused below.
            if control != UIA_EditControlTypeId && control != UIA_DocumentControlTypeId {
                return Err(refused("What has the keyboard is not a text field."));
            }
            if element.CurrentProcessId().map_err(unsupported)? as u32 != self.pid {
                return Err(refused("The field belongs to another process."));
            }
            if !self
                .automation
                .CompareElements(&element, &self.element)
                .map_err(unsupported)?
                .as_bool()
            {
                return Err(refused("Another field has the keyboard now."));
            }
            if !element
                .CurrentHasKeyboardFocus()
                .map_err(unsupported)?
                .as_bool()
            {
                return Err(refused("The field does not say that it has the keyboard."));
            }
            if !element.CurrentIsEnabled().map_err(unsupported)?.as_bool() {
                return Err(refused("The field is disabled."));
            }
            if element.CurrentIsOffscreen().map_err(unsupported)?.as_bool() {
                return Err(refused("The field is not visible."));
            }
            refuse_password(&element)?;
            // Virtual edits may have no HWND. Their nearest native host must have the keyboard.
            let walker = self.automation.RawViewWalker().map_err(unsupported)?;
            let mut node = element.clone();
            for _ in 0..64 {
                let handle = node.CurrentNativeWindowHandle().map_err(unsupported)?;
                if !handle.is_invalid() {
                    if !has_keyboard(handle, self.focus) {
                        return Err(refused("The field is not in the window with the keyboard."));
                    }
                    let pattern: IUIAutomationValuePattern = element
                        .GetCurrentPatternAs(UIA_ValuePatternId)
                        .map_err(unsupported)?;
                    if pattern.CurrentIsReadOnly().map_err(unsupported)?.as_bool() {
                        return Err(refused("The field cannot be changed."));
                    }
                    self.check_focus()?;
                    return Ok(pattern);
                }
                node = walker.GetParentElement(&node).map_err(unsupported)?;
                if node.CurrentProcessId().map_err(unsupported)? as u32 != self.pid {
                    return Err(refused("The field is inside another process."));
                }
            }
        }
        Err(refused("The field belongs to no window."))
    }

    pub fn read(&self) -> Result<FieldText, HelperError> {
        let text = value(&self.pattern()?)?;
        self.check_focus()?;
        Ok(FieldText {
            target: self.target.clone(),
            text,
        })
    }

    pub fn replace(
        &self,
        pid: u32,
        app_id: &str,
        target: &str,
        expected: &str,
        text: &str,
        permit: &Permit,
    ) -> Result<FieldText, HelperError> {
        if !self.matches_process(pid, app_id) || self.target != target {
            return Err(stale());
        }
        let pattern = self.pattern()?;
        let mut until = None;
        checked_replace(
            target,
            expected,
            text,
            || self.read(),
            || {
                self.check_focus()?;
                if !permit.begin() {
                    return Err(stopped());
                }
                unsafe { pattern.SetValue(&BSTR::from(text)) }
                    .map_err(|error| action_error(error.code().0 as u32, true))
            },
            // Whether this field took the text does not depend on where the keyboard went since.
            || {
                refuse_password(&self.element)?;
                value(&pattern)
            },
            || {
                let until = *until.get_or_insert_with(|| Instant::now() + READBACK_LIMIT);
                thread::sleep(POLL);
                Instant::now() < until
            },
        )
    }
}

#[cfg(test)]
mod tests {
    use ::windows::Win32::UI::WindowsAndMessaging::{CreateWindowExW, WS_CHILD, WS_OVERLAPPED};
    use ::windows::core::w;

    use super::*;
    use crate::permit::{LIMIT, Stop};

    fn new_window(parent: Option<HWND>) -> HWND {
        let style = parent.map_or(WS_OVERLAPPED, |_| WS_CHILD);
        unsafe {
            CreateWindowExW(
                Default::default(),
                w!("STATIC"),
                None,
                style,
                0,
                0,
                10,
                10,
                parent,
                None,
                None,
                None,
            )
        }
        .unwrap()
    }

    #[test]
    fn a_field_has_the_keyboard_through_the_window_around_it_but_not_beside_it() {
        let browser = new_window(None);
        let (page, bar) = (new_window(Some(browser)), new_window(Some(browser)));
        assert!(has_keyboard(page, page));
        assert!(has_keyboard(page, browser));
        assert!(has_keyboard(browser, page));
        assert!(!has_keyboard(page, bar));
        assert!(!has_keyboard(page, new_window(None)));
    }

    #[test]
    fn rejects_executable_mismatch_before_touching_foreground_or_uia() {
        let pid = std::process::id();
        let wrong = format!("{}.other", windows::app_id_of(pid));
        let permit = Stop::default().permit(Instant::now(), LIMIT);
        assert_eq!(
            activate(pid, &wrong, &permit).unwrap_err().code,
            ErrorCode::PermissionDenied
        );
        let result = Field::focused(pid, wrong);
        assert!(matches!(
            result,
            Err(HelperError {
                code: ErrorCode::PermissionDenied,
                ..
            })
        ));
    }
}
