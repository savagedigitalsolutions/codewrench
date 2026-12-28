//! The Windows side of the helper. Coordinates are physical pixels of the primary monitor: the
//! process is per-monitor DPI aware, so nothing is scaled behind the app's back.

mod act;
mod apps;
mod browser;
mod capture;
mod displays;
mod elements;
mod focus;
mod handlers;
mod input;
mod launch;
mod menu;
mod moved;
mod semantic;
mod typing;
mod uia;
mod watch;
mod window_list;
mod windows;

use std::io;
use std::os::windows::io::AsRawHandle;
use std::sync::mpsc::Sender;

use ::windows::Win32::Foundation::{
    HANDLE, HANDLE_FLAG_INHERIT, HANDLE_FLAGS, SetHandleInformation,
};
use ::windows::Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize};
use ::windows::Win32::UI::HiDpi::{
    DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetProcessDpiAwarenessContext,
};
use serde_json::Value;

use self::moved::Moved;
use crate::decide::{self, Key, Need, secure_field, stopped};
use crate::hands::{ActResult, AddressResult, AssistResult, HandsRequest, OpenResult};
use crate::permit::{Permit, Stop};
use crate::protocol::{
    self, AppsResult, Empty, FieldText, HelloResult, HelperError, InputEvent, PermissionsResult,
    Point, Request,
};

pub struct Host {
    ignore_pids: Vec<u32>,
    watch: watch::Watch,
    field: Option<semantic::Field>,
    elements: elements::Elements,
    window_ids: window_list::WindowIds,
    /// Left by the last input, when that was a scrolling key.
    waited: Option<focus::Waited>,
    /// The mouse button that is down and what it was pressed with.
    pressed: Option<Permit>,
    /// When something here could last have given the keyboard to another field.
    moved: Option<Moved>,
}

/// Keeps the helper's own pipes from the apps it starts: one that held them would look like a helper
/// that is still running.
fn keep_pipes() {
    for pipe in [
        io::stdin().as_raw_handle(),
        io::stdout().as_raw_handle(),
        io::stderr().as_raw_handle(),
    ] {
        // Without a pipe there is nothing to keep.
        let _ =
            unsafe { SetHandleInformation(HANDLE(pipe), HANDLE_FLAG_INHERIT.0, HANDLE_FLAGS(0)) };
    }
}

impl Host {
    pub fn new(lines: Sender<String>, stop: Stop) -> Self {
        keep_pipes();
        unsafe {
            // Already set (an app manifest) is fine; anything else leaves coordinates scaled.
            let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            let _ = RoInitialize(RO_INIT_MULTITHREADED);
        }
        Host {
            ignore_pids: Vec::new(),
            field: None,
            watch: watch::Watch::new(lines, stop),
            elements: elements::Elements::new(),
            window_ids: window_list::WindowIds::new(),
            waited: None,
            pressed: None,
            moved: None,
        }
    }

    /// Does what is asked for as long as `permit` holds.
    pub fn handle(&mut self, request: Request, permit: &Permit) -> Result<Value, HelperError> {
        let moves = decide::moves_keyboard(&request);
        let result = self.perform(request, permit);
        // After a failure too: it may have come after the click.
        if moves {
            self.moved = Some(Moved::by_request(self.moved.take()));
        }
        result
    }

    fn perform(&mut self, request: Request, permit: &Permit) -> Result<Value, HelperError> {
        match request {
            Request::Hello => protocol::result(HelloResult {
                protocol: protocol::PROTOCOL_VERSION,
                os: "windows",
                semantic: Some(true),
                hands: Some(true),
                version: env!("CARGO_PKG_VERSION"),
            }),
            Request::Configure { ignore_pids } => {
                self.field = None;
                self.ignore_pids = ignore_pids;
                protocol::result(Empty {})
            }
            // Windows asks for neither; what it does refuse is input to elevated windows.
            Request::Permissions => protocol::result(PermissionsResult {
                accessibility: true,
                screen_recording: true,
            }),
            Request::Apps => protocol::result(AppsResult {
                apps: windows::running_apps(),
            }),
            Request::Frontmost => protocol::result(windows::frontmost()),
            Request::ActivateApp { pid, app_id } => {
                self.field = None;
                protocol::result(semantic::activate(pid, &app_id, permit)?)
            }
            Request::FocusedText { pid, app_id } => {
                let read = self.focused_text(pid, &app_id);
                protocol::result(read.map_err(|error| self.explain(error, pid, &app_id))?)
            }
            Request::ReplaceText {
                pid,
                app_id,
                target,
                expected,
                text,
            } => {
                let replaced = self.replace_text(pid, &app_id, &target, &expected, &text, permit);
                protocol::result(replaced.map_err(|error| self.explain(error, pid, &app_id))?)
            }
            Request::WindowAt { x, y } => {
                protocol::result(windows::window_at(x, y, &self.ignore_pids))
            }
            Request::Cursor => {
                let (x, y) = input::cursor();
                protocol::result(Point { x, y })
            }
            Request::Capture {
                app_ids,
                max_width,
                max_height,
                region,
                display_id,
            } => protocol::result(capture::capture(
                &app_ids,
                max_width,
                max_height,
                region,
                display_id.as_deref(),
            )?),
            Request::Input { event } => {
                self.input(&event, permit)?;
                protocol::result(Empty {})
            }
            Request::Watch { on } => {
                self.watch.set(on)?;
                protocol::result(Empty {})
            }
            Request::Hands(request) => self.work_by_name(request, permit),
        }
    }

    fn focused_text(&mut self, pid: u32, app_id: &str) -> Result<FieldText, HelperError> {
        if let Some(field) = &self.field
            && field.matches_process(pid, app_id)
            && let Ok(result) = field.read()
        {
            return Ok(result);
        }
        self.field = None;
        let field = semantic::Field::focused(pid, app_id.to_owned())?;
        let result = field.read()?;
        self.field = Some(field);
        Ok(result)
    }

    fn replace_text(
        &mut self,
        pid: u32,
        app_id: &str,
        target: &str,
        expected: &str,
        text: &str,
        permit: &Permit,
    ) -> Result<FieldText, HelperError> {
        let field = self.field.take().ok_or_else(semantic::stale)?;
        let result = field.replace(pid, app_id, target, expected, text, permit)?;
        self.field = Some(field);
        Ok(result)
    }

    /// Whatever else was in the way, a password field of this app that has the keyboard is the
    /// reason to give.
    fn explain(&mut self, error: HelperError, pid: u32, app_id: &str) -> HelperError {
        let is_password = decide::password_explains(error.code)
            && semantic::is_in_front(pid, app_id)
            && focus::is_password(self.elements.automation().ok().as_ref());
        if is_password { secure_field() } else { error }
    }

    fn input(&mut self, event: &InputEvent, permit: &Permit) -> Result<(), HelperError> {
        let earlier = self.waited.take();
        if event.is_release() {
            let is_button = matches!(event, InputEvent::Button { .. });
            let pressed = self.pressed.take_if(|_| is_button);
            let released = if pressed.is_some_and(|pressed| pressed.is_cancelled()) {
                input::release_away(event)
            } else {
                input::perform(event)
            };
            // Letting go counts as well: it is what presses a button.
            let stays = matches!(event, InputEvent::Key { key, modifiers, .. }
                if decide::key_does(key, modifiers) == Key::Edits);
            if !stays {
                self.moved = Some(Moved::by_release(self.moved.take()));
            }
            return released;
        }
        let (waited, moved) = match event {
            InputEvent::Text { text } => {
                let automation = self.elements.automation().ok();
                return typing::type_text(automation.as_ref(), permit, text, &mut self.moved);
            }
            InputEvent::Key { key, modifiers, .. } => {
                let automation = self.elements.automation().ok();
                let automation = automation.as_ref();
                let need = decide::key_need(event);
                let page =
                    automation.filter(|_| need != Need::Scroll && focus::in_page(automation));
                if need == Need::Write {
                    moved::settle(self.moved.as_ref(), page, permit)?;
                }
                let waited = if decide::only_closes(event) && focus::may_close_now(automation) {
                    None
                } else {
                    focus::check(automation, need, earlier)?
                };
                if need == Need::Write {
                    self.moved = None;
                }
                let moved = match need {
                    Need::Scroll => self.moved.clone(),
                    _ => Some(Moved::by_key(
                        self.moved.as_ref(),
                        decide::key_does(key, modifiers),
                        page,
                        permit,
                    )),
                };
                (waited, moved)
            }
            InputEvent::Button { x, y, .. } => {
                let (at_x, at_y) = input::cursor();
                let (x, y) = (x.unwrap_or(at_x), y.unwrap_or(at_y));
                (None, Some(Moved::by_click(self.moved.clone(), x, y)))
            }
            InputEvent::Move { .. } | InputEvent::Scroll { .. } => (None, self.moved.clone()),
        };
        if !permit.begin() {
            return Err(stopped());
        }
        if event.is_press() {
            self.pressed = Some(permit.clone());
        }
        // Also when it fails: a part of it may have gone out.
        self.moved = moved;
        input::perform(event)?;
        self.waited = waited;
        Ok(())
    }

    fn work_by_name(
        &mut self,
        request: HandsRequest,
        permit: &Permit,
    ) -> Result<Value, HelperError> {
        match request {
            HandsRequest::Elements {
                pid,
                app_id,
                window_id,
                query,
                max,
            } => protocol::result(self.elements.list(
                &self.window_ids,
                pid,
                &app_id,
                window_id.as_deref(),
                query.as_deref(),
                max,
            )?),
            HandsRequest::Element { target } => protocol::result(self.elements.read(&target)?),
            HandsRequest::Act {
                target,
                expect,
                action,
            } => {
                let listed = self.elements.find(&target)?;
                let automation = self.elements.automation()?;
                let element = act::act(&automation, listed, &target, &expect, action, permit)?;
                protocol::result(ActResult { element })
            }
            HandsRequest::SetText {
                target,
                expect,
                expected,
                text,
            } => {
                let listed = self.elements.find(&target)?;
                let automation = self.elements.automation()?;
                protocol::result(act::set(
                    &automation,
                    listed,
                    &target,
                    &expect,
                    expected,
                    text,
                    permit,
                )?)
            }
            HandsRequest::Menu { pid, app_id, path } => {
                windows::verify_process(pid, &app_id)?;
                menu::choose(&self.elements.automation()?, pid, path, permit)?;
                protocol::result(Empty {})
            }
            HandsRequest::Assist { pid, app_id, on } => {
                let on = browser::assist(&mut self.elements, pid, app_id, on)?;
                protocol::result(AssistResult { on })
            }
            HandsRequest::PageAddress {
                pid,
                app_id,
                window_id,
            } => {
                // First, so that a window whose whole app has gone is `not_found` as well.
                let named = window_id
                    .map(|id| self.window_ids.find(&id, pid))
                    .transpose()?;
                let automation = self.elements.automation()?;
                let address = browser::page_address(&automation, named, pid, &app_id)?;
                protocol::result(AddressResult { address })
            }
            HandsRequest::InstalledApps { query } => protocol::result(apps::installed(query)?),
            HandsRequest::LaunchApp { launch_id } => {
                protocol::result(launch::launch(launch_id, permit)?)
            }
            HandsRequest::OpenTarget { target, app_id } => {
                let app = launch::open(target, app_id, permit)?;
                protocol::result(OpenResult { app })
            }
            HandsRequest::Windows { app_ids } => {
                protocol::result(window_list::list(&mut self.window_ids, &app_ids)?)
            }
            HandsRequest::FocusWindow {
                pid,
                app_id,
                window_id,
            } => {
                windows::verify_process(pid, &app_id)?;
                let window = self.window_ids.find(&window_id, pid)?;
                if !permit.begin() {
                    return Err(stopped());
                }
                protocol::result(window_list::focus(window, pid)?)
            }
            HandsRequest::Displays => protocol::result(displays::list()),
        }
    }

    pub fn shutdown(&mut self) {
        let _ = self.watch.set(false);
    }
}
