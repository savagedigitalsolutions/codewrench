//! The displays, in physical pixels. The main one starts at 0,0.

use ::windows::Win32::Foundation::{LPARAM, RECT};
use ::windows::Win32::Graphics::Gdi::{
    EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFO, MONITORINFOEXW,
};
use ::windows::Win32::UI::WindowsAndMessaging::MONITORINFOF_PRIMARY;
use ::windows::core::BOOL;

use crate::decide::{display_id, not_found};
use crate::hands::{Display, DisplaysResult};
use crate::protocol::{HelperError, Rect};

const MAX_DISPLAYS: usize = 16;

pub struct Screen {
    id: String,
    pub main: bool,
    pub frame: Rect,
}

fn screens() -> Vec<Screen> {
    unsafe extern "system" fn collect(
        monitor: HMONITOR,
        _: HDC,
        _: *mut RECT,
        list: LPARAM,
    ) -> BOOL {
        let list = unsafe { &mut *(list.0 as *mut Vec<Screen>) };
        let mut info = MONITORINFOEXW::default();
        info.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
        let read = unsafe { GetMonitorInfoW(monitor, (&mut info as *mut MONITORINFOEXW).cast()) };
        let MONITORINFO {
            rcMonitor: frame,
            dwFlags: flags,
            ..
        } = info.monitorInfo;
        if read.as_bool() {
            let end = info.szDevice.iter().position(|&unit| unit == 0);
            let device = &info.szDevice[..end.unwrap_or(info.szDevice.len())];
            list.push(Screen {
                id: display_id(&String::from_utf16_lossy(device)),
                main: flags & MONITORINFOF_PRIMARY != 0,
                frame: Rect {
                    x: frame.left,
                    y: frame.top,
                    width: frame.right - frame.left,
                    height: frame.bottom - frame.top,
                },
            });
        }
        BOOL(1)
    }
    let mut list: Vec<Screen> = Vec::new();
    unsafe {
        let _ = EnumDisplayMonitors(
            None,
            None,
            Some(collect),
            LPARAM(&mut list as *mut Vec<Screen> as isize),
        );
    }
    list.sort_by_key(|screen| !screen.main);
    list.truncate(MAX_DISPLAYS);
    list
}

pub fn list() -> DisplaysResult {
    DisplaysResult {
        displays: screens()
            .into_iter()
            .map(|screen| Display {
                display_id: screen.id,
                main: screen.main,
                bounds: screen.frame.into(),
                scale: 1,
            })
            .collect(),
    }
}

pub fn find(id: &str) -> Result<Screen, HelperError> {
    screens()
        .into_iter()
        .find(|screen| screen.id == id)
        .ok_or_else(|| not_found("That display is not connected."))
}
