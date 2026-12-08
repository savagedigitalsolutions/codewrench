//! Posts the agent's input with SendInput. Every event carries `OWN_EVENT_TAG` in dwExtraInfo,
//! so the input watch (and nothing else that matters) can tell it from the owner's.

use ::windows::Win32::Foundation::POINT;
use ::windows::Win32::UI::Input::KeyboardAndMouse::{
    INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBD_EVENT_FLAGS, KEYBDINPUT,
    KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MAPVK_VK_TO_VSC, MOUSE_EVENT_FLAGS,
    MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP,
    MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN,
    MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK, MOUSEEVENTF_WHEEL, MOUSEINPUT, MapVirtualKeyW,
    SendInput, VIRTUAL_KEY, VK_RETURN, VkKeyScanW,
};
use ::windows::Win32::UI::WindowsAndMessaging::{
    GetCursorPos, GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
    SM_YVIRTUALSCREEN,
};

use crate::protocol::{
    self, ButtonAction, ErrorCode, HelperError, InputEvent, KeySpec, MouseButton, TextStroke,
    VirtualKey,
};

/// "CWHOST" in ASCII: marks the helper's own input.
pub const OWN_EVENT_TAG: usize = 0x4357_484f_5354;

pub fn cursor() -> (i32, i32) {
    let mut point = POINT::default();
    let _ = unsafe { GetCursorPos(&mut point) };
    (point.x, point.y)
}

fn mouse(flags: MOUSE_EVENT_FLAGS, dx: i32, dy: i32, data: i32) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                mouseData: data as u32,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: OWN_EVENT_TAG,
            },
        },
    }
}

fn key_input(vk: u16, scan: u16, flags: KEYBD_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(vk),
                wScan: scan,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: OWN_EVENT_TAG,
            },
        },
    }
}

fn virtual_key(key: VirtualKey, up: bool) -> INPUT {
    let scan = unsafe { MapVirtualKeyW(u32::from(key.vk), MAPVK_VK_TO_VSC) } as u16;
    let mut flags = KEYBD_EVENT_FLAGS(0);
    if key.extended {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    if up {
        flags |= KEYEVENTF_KEYUP;
    }
    key_input(key.vk, scan, flags)
}

fn unicode(unit: u16, up: bool) -> INPUT {
    let flags = if up {
        KEYEVENTF_UNICODE | KEYEVENTF_KEYUP
    } else {
        KEYEVENTF_UNICODE
    };
    key_input(0, unit, flags)
}

/// A move to an absolute screen pixel, normalized over the whole virtual desktop.
fn move_to(x: i32, y: i32) -> INPUT {
    let (left, top, width, height) = unsafe {
        (
            GetSystemMetrics(SM_XVIRTUALSCREEN),
            GetSystemMetrics(SM_YVIRTUALSCREEN),
            GetSystemMetrics(SM_CXVIRTUALSCREEN),
            GetSystemMetrics(SM_CYVIRTUALSCREEN),
        )
    };
    mouse(
        MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
        protocol::normalize_absolute(x, left, width),
        protocol::normalize_absolute(y, top, height),
        0,
    )
}

fn button_flags(button: MouseButton) -> (MOUSE_EVENT_FLAGS, MOUSE_EVENT_FLAGS) {
    match button {
        MouseButton::Left => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
        MouseButton::Right => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
        MouseButton::Middle => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
    }
}

/// The keys for one key event. A character the layout cannot type as a key goes as Unicode.
fn key_inputs(
    key: &str,
    modifiers: &[protocol::Modifier],
    action: protocol::KeyAction,
) -> Option<Vec<INPUT>> {
    let (key, layout) = match protocol::key_spec(key)? {
        KeySpec::Named(key) => (key, Vec::new()),
        KeySpec::Char(ch) => {
            let mut units = [0u16; 2];
            let units = ch.encode_utf16(&mut units);
            let scanned = if units.len() == 1 {
                unsafe { VkKeyScanW(units[0]) }
            } else {
                -1
            };
            if scanned == -1 {
                // Not on this keyboard layout: type the character itself.
                let mut inputs = Vec::new();
                if action != protocol::KeyAction::Up {
                    inputs.extend(units.iter().map(|unit| unicode(*unit, false)));
                }
                if action != protocol::KeyAction::Down {
                    inputs.extend(units.iter().map(|unit| unicode(*unit, true)));
                }
                return Some(inputs);
            }
            let vk = (scanned as u16) & 0xff;
            let shift_state = ((scanned as u16) >> 8) as u8;
            (
                VirtualKey {
                    vk,
                    extended: false,
                },
                protocol::layout_modifiers(shift_state),
            )
        }
    };
    let held: Vec<VirtualKey> = protocol::merge_modifiers(modifiers, &layout)
        .into_iter()
        .map(protocol::modifier_key)
        .collect();
    Some(
        protocol::key_strokes(action, &held, key)
            .into_iter()
            .map(|(key, up)| virtual_key(key, up))
            .collect(),
    )
}

fn inputs_for(event: &InputEvent) -> Result<Vec<INPUT>, HelperError> {
    Ok(match event {
        InputEvent::Move { x, y } => vec![move_to(*x, *y)],
        InputEvent::Button {
            button,
            action,
            count,
            x,
            y,
        } => {
            let mut inputs = Vec::new();
            if let (Some(x), Some(y)) = (x, y) {
                inputs.push(move_to(*x, *y));
            }
            let (down, up) = button_flags(*button);
            match action {
                ButtonAction::Down => inputs.push(mouse(down, 0, 0, 0)),
                ButtonAction::Up => inputs.push(mouse(up, 0, 0, 0)),
                ButtonAction::Click => {
                    // Clicks in one SendInput call land within the double-click time.
                    for _ in 0..count.unwrap_or(1).clamp(1, 3) {
                        inputs.push(mouse(down, 0, 0, 0));
                        inputs.push(mouse(up, 0, 0, 0));
                    }
                }
            }
            inputs
        }
        InputEvent::Scroll { x, y, dx, dy } => {
            let mut inputs = vec![move_to(*x, *y)];
            if *dy != 0 {
                inputs.push(mouse(
                    MOUSEEVENTF_WHEEL,
                    0,
                    0,
                    protocol::wheel_delta(*dy, true),
                ));
            }
            if *dx != 0 {
                inputs.push(mouse(
                    MOUSEEVENTF_HWHEEL,
                    0,
                    0,
                    protocol::wheel_delta(*dx, false),
                ));
            }
            inputs
        }
        InputEvent::Key {
            key,
            modifiers,
            action,
        } => key_inputs(key, modifiers, *action).ok_or_else(|| {
            HelperError::new(ErrorCode::InvalidRequest, format!("Unknown key {key}."))
        })?,
        InputEvent::Text { text } => protocol::text_strokes(text)
            .into_iter()
            .map(|stroke| match stroke {
                TextStroke::Unicode { unit, up } => unicode(unit, up),
                TextStroke::Return { up } => virtual_key(
                    VirtualKey {
                        vk: VK_RETURN.0,
                        extended: false,
                    },
                    up,
                ),
            })
            .collect(),
    })
}

pub fn perform(event: &InputEvent) -> Result<(), HelperError> {
    let inputs = inputs_for(event)?;
    if inputs.is_empty() {
        return Ok(());
    }
    let sent = unsafe { SendInput(&inputs, size_of::<INPUT>() as i32) };
    if (sent as usize) < inputs.len() {
        // Windows drops input aimed at a window running as administrator (UIPI).
        return Err(HelperError::new(
            ErrorCode::ElevatedTarget,
            "Windows did not deliver that input. A normal app cannot control a window running as administrator.",
        ));
    }
    Ok(())
}
