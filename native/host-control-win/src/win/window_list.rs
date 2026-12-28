//! The windows of the apps the caller names, the ids they go by, and bringing one to the front.

use std::time::{Duration, Instant};

use ::windows::Win32::Foundation::HWND;
use ::windows::Win32::UI::WindowsAndMessaging::{
    GetForegroundWindow, GetWindowPlacement, IsIconic, IsWindow, WINDOWPLACEMENT,
};

use super::{semantic, windows};
use crate::decide::{Ids, cut, not_found};
use crate::hands::{MAX_NAME_UNITS, MAX_TITLE_UNITS, WindowEntry, WindowsResult};
use crate::protocol::{ErrorCode, HelperError, Rect, WindowInfo};

const MAX_WINDOWS: usize = 100;

struct Known {
    id: String,
    /// An `HWND`, kept as a number: Windows gives it to a new window after this one closes, so
    /// it only counts together with the process.
    window: isize,
    pid: u32,
}

pub struct WindowIds {
    ids: Ids,
    known: Vec<Known>,
}

impl WindowIds {
    pub fn new() -> Self {
        WindowIds {
            ids: Ids::new('w'),
            known: Vec::new(),
        }
    }

    fn id_of(&mut self, window: HWND, pid: u32) -> String {
        let key = window.0 as isize;
        self.known
            .retain(|known| belongs(HWND(known.window as _), known.pid));
        if let Some(known) = self
            .known
            .iter()
            .find(|known| known.window == key && known.pid == pid)
        {
            return known.id.clone();
        }
        let id = self.ids.next();
        self.known.push(Known {
            id: id.clone(),
            window: key,
            pid,
        });
        id
    }

    /// The window an id stands for, while it is open and belongs to that process.
    pub fn find(&self, id: &str, pid: u32) -> Result<HWND, HelperError> {
        self.known
            .iter()
            .find(|known| known.id == id && known.pid == pid)
            .map(|known| HWND(known.window as _))
            .filter(|window| belongs(*window, pid))
            .ok_or_else(closed)
    }
}

pub fn closed() -> HelperError {
    not_found("That window is not open any more.")
}

pub fn belongs(window: HWND, pid: u32) -> bool {
    unsafe { IsWindow(Some(window)) }.as_bool() && windows::pid_of(window) == pid
}

/// The app's window nearest the front, minimised ones last.
pub fn front_window(pid: u32) -> Result<HWND, HelperError> {
    let front = unsafe { GetForegroundWindow() };
    if windows::pid_of(front) == pid && windows::is_app_window(front) {
        return Ok(front);
    }
    let of_process = |window: &HWND| windows::pid_of(*window) == pid;
    windows::app_windows()
        .into_iter()
        .find(of_process)
        .or_else(|| {
            windows::activation_windows()
                .unwrap_or_default()
                .into_iter()
                .find(of_process)
        })
        .ok_or_else(|| not_found("The app has no open window."))
}

/// Where a minimised window goes when it is restored.
fn restored_frame(window: HWND) -> Option<Rect> {
    let mut placement = WINDOWPLACEMENT {
        length: size_of::<WINDOWPLACEMENT>() as u32,
        ..Default::default()
    };
    unsafe { GetWindowPlacement(window, &mut placement) }.ok()?;
    let normal = placement.rcNormalPosition;
    Some(Rect {
        x: normal.left,
        y: normal.top,
        width: normal.right - normal.left,
        height: normal.bottom - normal.top,
    })
}

/// Front to back. The title of a window of any other app is never asked for.
pub fn list(ids: &mut WindowIds, app_ids: &[String]) -> Result<WindowsResult, HelperError> {
    let wanted: Vec<String> = app_ids.iter().map(|id| id.to_lowercase()).collect();
    let front = unsafe { GetForegroundWindow() };
    let windows = windows::activation_windows()
        .map_err(|_| {
            HelperError::new(
                ErrorCode::CaptureFailed,
                "Windows did not list the open windows.",
            )
        })?
        .into_iter()
        .filter_map(|window| {
            let pid = windows::pid_of(window);
            if pid == 0 || !wanted.contains(&windows::app_id_of(pid)) {
                return None;
            }
            let minimized = unsafe { IsIconic(window) }.as_bool();
            let frame = if minimized {
                restored_frame(window)
            } else {
                windows::frame_of(window)
            }
            .filter(|frame| frame.width > 0 && frame.height > 0)?;
            let app = windows::app_of(pid);
            Some(WindowEntry {
                window_id: ids.id_of(window, pid),
                pid,
                app_id: app.id,
                app_name: cut(&app.name, MAX_NAME_UNITS).to_owned(),
                title: windows::title_of(window)
                    .map(|title| cut(&title, MAX_TITLE_UNITS).to_owned()),
                bounds: frame.into(),
                focused: window == front,
                minimized,
            })
        })
        .take(MAX_WINDOWS)
        .collect();
    Ok(WindowsResult { windows })
}

/// Brings `window` to the front and answers once it is there.
pub fn focus(window: HWND, pid: u32) -> Result<WindowInfo, HelperError> {
    windows::bring_to_front(window);
    let deadline = Instant::now() + Duration::from_millis(1_500);
    while !semantic::is_front(window) {
        if !belongs(window, pid) {
            return Err(not_found("That window is not open any more."));
        }
        if Instant::now() >= deadline {
            return Err(HelperError::new(
                ErrorCode::InputFailed,
                "Windows did not let that window come to the front.",
            ));
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    let info = windows::window_info(window);
    Ok(WindowInfo {
        title: info
            .title
            .map(|title| cut(&title, MAX_TITLE_UNITS).to_owned()),
        ..info
    })
}
