//! The Windows side of the helper. Coordinates are physical pixels of the primary monitor: the
//! process is per-monitor DPI aware, so nothing is scaled behind the app's back.

mod capture;
mod input;
mod watch;
mod windows;

use std::sync::mpsc::Sender;

use ::windows::Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize};
use ::windows::Win32::UI::HiDpi::{
    DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetProcessDpiAwarenessContext,
};
use serde_json::Value;

use crate::protocol::{
    self, AppsResult, Empty, HelloResult, HelperError, PermissionsResult, Point, Request,
};

pub struct Host {
    ignore_pids: Vec<u32>,
    watch: watch::Watch,
}

impl Host {
    pub fn new(lines: Sender<String>) -> Self {
        unsafe {
            // Already set (an app manifest) is fine; anything else leaves coordinates scaled.
            let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            let _ = RoInitialize(RO_INIT_MULTITHREADED);
        }
        Host {
            ignore_pids: Vec::new(),
            watch: watch::Watch::new(lines),
        }
    }

    pub fn handle(&mut self, request: Request) -> Result<Value, HelperError> {
        match request {
            Request::Hello => protocol::result(HelloResult {
                protocol: protocol::PROTOCOL_VERSION,
                os: "windows",
                version: env!("CARGO_PKG_VERSION"),
            }),
            Request::Configure { ignore_pids } => {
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
            } => protocol::result(capture::capture(&app_ids, max_width, max_height, region)?),
            Request::Input { event } => {
                input::perform(&event)?;
                protocol::result(Empty {})
            }
            Request::Watch { on } => {
                self.watch.set(on)?;
                protocol::result(Empty {})
            }
        }
    }

    pub fn shutdown(&mut self) {
        let _ = self.watch.set(false);
    }
}
