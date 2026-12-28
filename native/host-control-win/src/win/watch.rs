//! Notices the owner taking over while an agent is in control. Low-level mouse and keyboard
//! hooks run on their own thread with a message loop; anything flagged injected (or carrying our
//! tag) is the agent's and is ignored. Only what the app needs leaves the hook: that the mouse
//! moved and by how much, that a button was pressed, and whether a key was Esc. Which other key
//! was pressed is never read or reported. Every event is passed on untouched. What the agent had
//! asked for before the owner took over is stopped right here, as the app hears of it only later.

use std::sync::Mutex;
use std::sync::mpsc::Sender;
use std::thread::{self, JoinHandle};
use std::time::Instant;

use ::windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
use ::windows::Win32::System::LibraryLoader::GetModuleHandleW;
use ::windows::Win32::System::Threading::GetCurrentThreadId;
use ::windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, VK_CONTROL, VK_ESCAPE, VK_LWIN, VK_MENU, VK_RWIN, VK_SHIFT,
};
use ::windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, GetMessageW, HHOOK, KBDLLHOOKSTRUCT, LLKHF_INJECTED, LLMHF_INJECTED, MSG,
    MSLLHOOKSTRUCT, PostThreadMessageW, SetTimer, SetWindowsHookExW, UnhookWindowsHookEx,
    WH_KEYBOARD_LL, WH_MOUSE_LL, WM_KEYDOWN, WM_LBUTTONDOWN, WM_MBUTTONDOWN, WM_MOUSEMOVE, WM_QUIT,
    WM_RBUTTONDOWN, WM_SYSKEYDOWN, WM_TIMER, WM_XBUTTONDOWN,
};
use ::windows::core::PCWSTR;

use super::input::OWN_EVENT_TAG;
use crate::permit::Stop;
use crate::protocol::{
    self, ErrorCode, HelperError, MOUSE_REPORT_INTERVAL, Modifier, MouseMovement, OwnerInput,
    OwnerKey, TakeoverMovement,
};

/// Hook callbacks have no context argument, so the watch's state lives here while it runs.
struct HookState {
    lines: Sender<String>,
    stop: Stop,
    movement: MouseMovement,
    takeover: TakeoverMovement,
}
static STATE: Mutex<Option<HookState>> = Mutex::new(None);

fn report(input: &OwnerInput) {
    if let Ok(mut state) = STATE.lock()
        && let Some(state) = state.as_mut()
    {
        match input {
            OwnerInput::Mouse { dx, dy } => {
                let now = Instant::now();
                if state.takeover.observe(*dx, *dy, now) {
                    state.stop.moved(now);
                }
            }
            OwnerInput::Button | OwnerInput::Key { .. } => state.stop.now(),
        }
        let _ = state.lines.send(protocol::input_line(input));
    }
}

fn held_modifiers() -> Vec<Modifier> {
    let down = |vk: u16| unsafe { GetAsyncKeyState(i32::from(vk)) } < 0;
    let mut modifiers = Vec::new();
    if down(VK_SHIFT.0) {
        modifiers.push(Modifier::Shift);
    }
    if down(VK_CONTROL.0) {
        modifiers.push(Modifier::Control);
    }
    if down(VK_MENU.0) {
        modifiers.push(Modifier::Alt);
    }
    if down(VK_LWIN.0) || down(VK_RWIN.0) {
        modifiers.push(Modifier::Meta);
    }
    modifiers
}

unsafe extern "system" fn mouse_hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 {
        let event = unsafe { &*(lparam.0 as *const MSLLHOOKSTRUCT) };
        let owner = event.flags & LLMHF_INJECTED == 0 && event.dwExtraInfo != OWN_EVENT_TAG;
        match wparam.0 as u32 {
            WM_MOUSEMOVE => {
                let moved = STATE.lock().ok().and_then(|mut state| {
                    state.as_mut().and_then(|state| {
                        state
                            .movement
                            .observe(event.pt.x, event.pt.y, owner, Instant::now())
                    })
                });
                if let Some((dx, dy)) = moved {
                    report(&OwnerInput::Mouse { dx, dy });
                }
            }
            WM_LBUTTONDOWN | WM_RBUTTONDOWN | WM_MBUTTONDOWN | WM_XBUTTONDOWN if owner => {
                report(&OwnerInput::Button);
            }
            _ => {}
        }
    }
    unsafe { CallNextHookEx(None, code, wparam, lparam) }
}

unsafe extern "system" fn keyboard_hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 {
        let event = unsafe { &*(lparam.0 as *const KBDLLHOOKSTRUCT) };
        let owner = event.flags.0 & LLKHF_INJECTED.0 == 0 && event.dwExtraInfo != OWN_EVENT_TAG;
        if owner && matches!(wparam.0 as u32, WM_KEYDOWN | WM_SYSKEYDOWN) {
            let key = if event.vkCode == u32::from(VK_ESCAPE.0) {
                OwnerKey::Escape
            } else {
                OwnerKey::Other
            };
            report(&OwnerInput::Key {
                key,
                modifiers: held_modifiers(),
            });
        }
    }
    unsafe { CallNextHookEx(None, code, wparam, lparam) }
}

pub struct Watch {
    lines: Sender<String>,
    stop: Stop,
    running: Option<(u32, JoinHandle<()>)>,
}

impl Watch {
    pub fn new(lines: Sender<String>, stop: Stop) -> Self {
        Watch {
            lines,
            stop,
            running: None,
        }
    }

    pub fn set(&mut self, on: bool) -> Result<(), HelperError> {
        if !on {
            if let Some((thread_id, handle)) = self.running.take() {
                unsafe {
                    let _ = PostThreadMessageW(thread_id, WM_QUIT, WPARAM(0), LPARAM(0));
                }
                let _ = handle.join();
            }
            if let Ok(mut state) = STATE.lock() {
                *state = None;
            }
            return Ok(());
        }
        if self.running.is_some() {
            return Ok(());
        }
        if let Ok(mut state) = STATE.lock() {
            *state = Some(HookState {
                lines: self.lines.clone(),
                stop: self.stop.clone(),
                movement: MouseMovement::default(),
                takeover: TakeoverMovement::default(),
            });
        }
        let (started, ready) = std::sync::mpsc::channel::<Result<u32, String>>();
        let handle = thread::spawn(move || {
            let module = unsafe { GetModuleHandleW(PCWSTR::null()) }.ok();
            let hooks: Result<(HHOOK, HHOOK), _> = unsafe {
                SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_hook), module.map(Into::into), 0)
                    .and_then(|mouse| {
                        SetWindowsHookExW(
                            WH_KEYBOARD_LL,
                            Some(keyboard_hook),
                            module.map(Into::into),
                            0,
                        )
                        .map(|keyboard| (mouse, keyboard))
                        .inspect_err(|_| {
                            let _ = UnhookWindowsHookEx(mouse);
                        })
                    })
            };
            let (mouse, keyboard) = match hooks {
                Ok(hooks) => hooks,
                Err(error) => {
                    let _ = started.send(Err(error.message()));
                    return;
                }
            };
            let _ = started.send(Ok(unsafe { GetCurrentThreadId() }));
            // Movement held back by the report interval goes out on this timer.
            unsafe { SetTimer(None, 0, MOUSE_REPORT_INTERVAL.as_millis() as u32, None) };
            let mut message = MSG::default();
            while unsafe { GetMessageW(&mut message, None, 0, 0) }.as_bool() {
                if message.message == WM_TIMER {
                    let moved = STATE.lock().ok().and_then(|mut state| {
                        state
                            .as_mut()
                            .and_then(|state| state.movement.flush(Instant::now()))
                    });
                    if let Some((dx, dy)) = moved {
                        report(&OwnerInput::Mouse { dx, dy });
                    }
                }
            }
            unsafe {
                let _ = UnhookWindowsHookEx(keyboard);
                let _ = UnhookWindowsHookEx(mouse);
            }
        });
        match ready.recv() {
            Ok(Ok(thread_id)) => {
                self.running = Some((thread_id, handle));
                Ok(())
            }
            Ok(Err(message)) => {
                let _ = handle.join();
                Err(HelperError::new(
                    ErrorCode::Unsupported,
                    format!("Could not watch the keyboard and mouse: {message}"),
                ))
            }
            Err(_) => Err(HelperError::new(
                ErrorCode::Unsupported,
                "The input watch did not start.",
            )),
        }
    }
}
