//! Which app owns a window, what is in front, what is under a point, and whether a process runs
//! elevated (input to it would be dropped by Windows, so the app refuses it up front).

use std::collections::HashSet;
use std::ffi::c_void;
use std::path::Path;

use ::windows::Win32::Foundation::{CloseHandle, HANDLE, HWND, LPARAM, POINT, RECT};
use ::windows::Win32::Graphics::Dwm::{
    DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute,
};
use ::windows::Win32::Security::{
    GetTokenInformation, TOKEN_ELEVATION, TOKEN_QUERY, TokenElevation,
};
use ::windows::Win32::Storage::FileSystem::{
    GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW,
};
use ::windows::Win32::System::Threading::{
    GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
};
use ::windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GA_ROOT, GW_HWNDNEXT, GWL_EXSTYLE, GetAncestor, GetForegroundWindow, GetWindow,
    GetWindowDisplayAffinity, GetWindowLongW, GetWindowTextLengthW, GetWindowTextW,
    GetWindowThreadProcessId, IsIconic, IsWindowVisible, WDA_EXCLUDEFROMCAPTURE, WS_EX_TOOLWINDOW,
    WindowFromPoint,
};
use ::windows::core::{BOOL, HSTRING, PWSTR};

use crate::protocol::{App, Rect, WindowInfo};

pub fn pid_of(window: HWND) -> u32 {
    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(window, Some(&mut pid)) };
    pid
}

pub fn title_of(window: HWND) -> Option<String> {
    let length = unsafe { GetWindowTextLengthW(window) };
    if length <= 0 {
        return None;
    }
    let mut buffer = vec![0u16; length as usize + 1];
    let copied = unsafe { GetWindowTextW(window, &mut buffer) };
    (copied > 0).then(|| String::from_utf16_lossy(&buffer[..copied as usize]))
}

/// The visible frame of a window on screen, without its drop shadow.
pub fn frame_of(window: HWND) -> Option<Rect> {
    let mut rect = RECT::default();
    unsafe {
        DwmGetWindowAttribute(
            window,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            (&mut rect as *mut RECT).cast::<c_void>(),
            size_of::<RECT>() as u32,
        )
    }
    .ok()?;
    Some(Rect {
        x: rect.left,
        y: rect.top,
        width: rect.right - rect.left,
        height: rect.bottom - rect.top,
    })
}

/// Hidden by DWM (a suspended Store app, another virtual desktop) though "visible".
fn is_cloaked(window: HWND) -> bool {
    let mut cloaked = 0u32;
    unsafe {
        DwmGetWindowAttribute(
            window,
            DWMWA_CLOAKED,
            (&mut cloaked as *mut u32).cast::<c_void>(),
            size_of::<u32>() as u32,
        )
    }
    .is_ok()
        && cloaked != 0
}

/// A window a person would call an app window: visible, not a tool palette, not cloaked.
pub fn is_app_window(window: HWND) -> bool {
    let shown = unsafe {
        IsWindowVisible(window).as_bool()
            && !IsIconic(window).as_bool()
            && (GetWindowLongW(window, GWL_EXSTYLE) as u32 & WS_EX_TOOLWINDOW.0) == 0
    };
    shown && !is_cloaked(window)
}

struct ProcessHandle(HANDLE);

impl Drop for ProcessHandle {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

fn open_process(pid: u32) -> Option<ProcessHandle> {
    unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }
        .ok()
        .map(ProcessHandle)
}

fn image_path(pid: u32) -> Option<String> {
    let process = open_process(pid)?;
    let mut buffer = vec![0u16; 1024];
    let mut size = buffer.len() as u32;
    unsafe {
        QueryFullProcessImageNameW(
            process.0,
            PROCESS_NAME_WIN32,
            PWSTR(buffer.as_mut_ptr()),
            &mut size,
        )
    }
    .ok()?;
    Some(String::from_utf16_lossy(&buffer[..size as usize]))
}

/// The executable's own description ("Google Chrome"), from its version resource.
fn file_description(path: &str) -> Option<String> {
    let name = HSTRING::from(path);
    let size = unsafe { GetFileVersionInfoSizeW(&name, None) };
    if size == 0 {
        return None;
    }
    let mut data = vec![0u8; size as usize];
    unsafe { GetFileVersionInfoW(&name, None, size, data.as_mut_ptr().cast()) }.ok()?;
    let mut translation: *mut c_void = std::ptr::null_mut();
    let mut length = 0u32;
    let found = unsafe {
        VerQueryValueW(
            data.as_ptr().cast(),
            &HSTRING::from("\\VarFileInfo\\Translation"),
            &mut translation,
            &mut length,
        )
    };
    let (language, codepage) = if found.as_bool() && length >= 4 {
        let pair = unsafe { std::slice::from_raw_parts(translation.cast::<u16>(), 2) };
        (pair[0], pair[1])
    } else {
        (0x0409, 0x04b0)
    };
    let mut value: *mut c_void = std::ptr::null_mut();
    let key = format!("\\StringFileInfo\\{language:04x}{codepage:04x}\\FileDescription");
    let found = unsafe {
        VerQueryValueW(
            data.as_ptr().cast(),
            &HSTRING::from(key),
            &mut value,
            &mut length,
        )
    };
    if !found.as_bool() || length <= 1 {
        return None;
    }
    let units = unsafe { std::slice::from_raw_parts(value.cast::<u16>(), length as usize) };
    let text = String::from_utf16_lossy(units);
    let text = text.trim_end_matches('\0').trim();
    (!text.is_empty()).then(|| text.to_string())
}

fn exe_name(path: Option<&str>, pid: u32) -> String {
    path.and_then(|path| Path::new(path).file_name())
        .map(|name| name.to_string_lossy().to_lowercase())
        .unwrap_or_else(|| format!("pid-{pid}"))
}

/// An app's id alone (its lower-case exe name), without reading its version resource.
pub fn app_id_of(pid: u32) -> String {
    exe_name(image_path(pid).as_deref(), pid)
}

pub fn app_of(pid: u32) -> App {
    let path = image_path(pid);
    let exe = exe_name(path.as_deref(), pid);
    let name = path
        .as_deref()
        .and_then(file_description)
        .unwrap_or_else(|| exe.trim_end_matches(".exe").to_string());
    App { id: exe, name, pid }
}

fn token_elevated(process: HANDLE) -> Option<bool> {
    let mut token = HANDLE::default();
    unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) }.ok()?;
    let token = ProcessHandle(token);
    let mut elevation = TOKEN_ELEVATION::default();
    let mut length = 0u32;
    unsafe {
        GetTokenInformation(
            token.0,
            TokenElevation,
            Some((&mut elevation as *mut TOKEN_ELEVATION).cast()),
            size_of::<TOKEN_ELEVATION>() as u32,
            &mut length,
        )
    }
    .ok()?;
    Some(elevation.TokenIsElevated != 0)
}

/// True when `pid` runs elevated and this helper does not. A token this helper may not read
/// belongs to a more privileged process, so that counts as elevated too.
pub fn is_elevated(pid: u32) -> bool {
    let ours = token_elevated(unsafe { GetCurrentProcess() }).unwrap_or(false);
    if ours {
        return false;
    }
    match open_process(pid) {
        Some(process) => token_elevated(process.0).unwrap_or(true),
        None => true,
    }
}

pub fn window_info(window: HWND) -> WindowInfo {
    if window.is_invalid() {
        return WindowInfo::NONE;
    }
    let pid = pid_of(window);
    if pid == 0 {
        return WindowInfo::NONE;
    }
    WindowInfo {
        app: Some(app_of(pid)),
        title: title_of(window),
        elevated: Some(is_elevated(pid)),
    }
}

pub fn frontmost() -> WindowInfo {
    window_info(unsafe { GetForegroundWindow() })
}

/// CodeWrench's own banner and border: excluded from capture and owned by an ignored process.
fn is_own_overlay(window: HWND, ignore_pids: &[u32]) -> bool {
    if !ignore_pids.contains(&pid_of(window)) {
        return false;
    }
    let mut affinity = 0u32;
    unsafe { GetWindowDisplayAffinity(window, &mut affinity) }.is_ok()
        && affinity == WDA_EXCLUDEFROMCAPTURE.0
}

/// The top-level window under a point, looking through CodeWrench's own overlays.
pub fn window_at(x: i32, y: i32, ignore_pids: &[u32]) -> WindowInfo {
    let mut window = unsafe { GetAncestor(WindowFromPoint(POINT { x, y }), GA_ROOT) };
    // The banner takes clicks, so WindowFromPoint can land on it: walk down the z-order.
    let mut steps = 0;
    while !window.is_invalid() && is_own_overlay(window, ignore_pids) && steps < 512 {
        steps += 1;
        let covers = |candidate: HWND| {
            is_app_window(candidate)
                && frame_of(candidate).is_some_and(|frame| frame.contains(x, y))
        };
        let mut next = unsafe { GetWindow(window, GW_HWNDNEXT) }.unwrap_or_default();
        while !next.is_invalid() && !covers(next) {
            next = unsafe { GetWindow(next, GW_HWNDNEXT) }.unwrap_or_default();
        }
        window = next;
    }
    window_info(window)
}

/// Top-level app windows, front to back.
pub fn app_windows() -> Vec<HWND> {
    unsafe extern "system" fn collect(window: HWND, list: LPARAM) -> BOOL {
        let list = unsafe { &mut *(list.0 as *mut Vec<HWND>) };
        if is_app_window(window) && title_of(window).is_some() {
            list.push(window);
        }
        BOOL(1)
    }
    let mut list: Vec<HWND> = Vec::new();
    unsafe {
        let _ = EnumWindows(Some(collect), LPARAM(&mut list as *mut Vec<HWND> as isize));
    }
    list
}

pub fn running_apps() -> Vec<App> {
    let mut seen = HashSet::new();
    app_windows()
        .into_iter()
        .filter_map(|window| {
            let pid = pid_of(window);
            (pid != 0 && seen.insert(pid)).then(|| app_of(pid))
        })
        .collect()
}
