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
    GetCursorPos, GetSystemMetrics, SM_CXSCREEN, SM_CXVIRTUALSCREEN, SM_CYSCREEN,
    SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
};

use crate::decide::outcome_unknown;
use crate::protocol::{
    self, ButtonAction, CharKey, ErrorCode, HelperError, InputEvent, KeySpec, MouseButton,
    TextStroke, VirtualKey,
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

/// The keys for one key event. A character the layout cannot type as a key goes as Unicode, unless
/// a modifier is held with it: then it would be typed as text instead.
fn key_inputs(
    key: &str,
    modifiers: &[protocol::Modifier],
    action: protocol::KeyAction,
) -> Result<Vec<INPUT>, HelperError> {
    let spec = protocol::key_spec(key).ok_or_else(|| {
        HelperError::new(ErrorCode::InvalidRequest, format!("Unknown key {key}."))
    })?;
    let (key, layout) = match spec {
        KeySpec::Named(key) => (key, Vec::new()),
        KeySpec::Char(ch) => {
            let mut units = [0u16; 2];
            let units = ch.encode_utf16(&mut units);
            let scanned = if units.len() == 1 {
                unsafe { VkKeyScanW(units[0]) }
            } else {
                -1
            };
            match protocol::char_key(ch, !modifiers.is_empty(), scanned) {
                Some(CharKey::Key(key, layout)) => (key, layout),
                Some(CharKey::Unicode) => {
                    let mut inputs = Vec::new();
                    if action != protocol::KeyAction::Up {
                        inputs.extend(units.iter().map(|unit| unicode(*unit, false)));
                    }
                    if action != protocol::KeyAction::Down {
                        inputs.extend(units.iter().map(|unit| unicode(*unit, true)));
                    }
                    return Ok(inputs);
                }
                None => {
                    return Err(HelperError::new(
                        ErrorCode::Unsupported,
                        "The keyboard layout has no key for that character, so it cannot be part of a shortcut.",
                    ));
                }
            }
        }
    };
    let held: Vec<VirtualKey> = protocol::merge_modifiers(modifiers, &layout)
        .into_iter()
        .map(protocol::modifier_key)
        .collect();
    Ok(protocol::key_strokes(action, &held, key)
        .into_iter()
        .map(|(key, up)| virtual_key(key, up))
        .collect())
}

/// Lets go of a button whose press the owner has stopped. Letting go over what was pressed would
/// complete the click, so the pointer is elsewhere for that moment. Something that was being
/// dragged is dropped there.
pub fn release_away(event: &InputEvent) -> Result<(), HelperError> {
    let InputEvent::Button { button, .. } = event else {
        return perform(event);
    };
    let before = cursor();
    let (width, height) = unsafe { (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN)) };
    let away = protocol::away_from(before.1, width, height);
    let (_, up) = button_flags(*button);
    send(&[move_to(away.0, away.1), mouse(up, 0, 0, 0)])?;
    // Read again, as the owner may be moving the mouse: that is often what stopped the press.
    let (x, y) = protocol::back_from(away, before, cursor());
    // The button is up by now, whatever becomes of this.
    let _ = send(&[move_to(x, y)]);
    Ok(())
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
        } => key_inputs(key, modifiers, *action)?,
        InputEvent::Text { text } => text_inputs(&protocol::text_strokes(text)),
    })
}

pub fn text_inputs(strokes: &[TextStroke]) -> Vec<INPUT> {
    strokes
        .iter()
        .map(|stroke| match *stroke {
            TextStroke::Unicode { unit, up } => unicode(unit, up),
            TextStroke::Return { up } => virtual_key(
                VirtualKey {
                    vk: VK_RETURN.0,
                    extended: false,
                },
                up,
            ),
        })
        .collect()
}

/// An input that moves and presses nothing.
pub fn nothing() {
    let inputs = [mouse(MOUSEEVENTF_MOVE, 0, 0, 0)];
    unsafe { SendInput(&inputs, size_of::<INPUT>() as i32) };
}

/// Does what the event says. Text goes through `typing`, which looks at the keyboard in between.
pub fn perform(event: &InputEvent) -> Result<(), HelperError> {
    send(&inputs_for(event)?)
}

pub fn send(inputs: &[INPUT]) -> Result<(), HelperError> {
    if inputs.is_empty() {
        return Ok(());
    }
    let sent = unsafe { SendInput(inputs, size_of::<INPUT>() as i32) } as usize;
    if sent > 0 && sent < inputs.len() {
        return Err(outcome_unknown(
            "Windows delivered only a part of that input. Look before doing anything else.",
        ));
    }
    if sent == 0 {
        // Windows drops input aimed at a window running as administrator (UIPI).
        return Err(HelperError::new(
            ErrorCode::ElevatedTarget,
            "Windows did not deliver that input. A normal app cannot control a window running as administrator.",
        ));
    }
    Ok(())
}
