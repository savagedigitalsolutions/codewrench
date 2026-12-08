//! The host control helper protocol, `apps/desktop/src/hostControl/helperProtocol.ts`: one JSON
//! request per stdin line, one answer per stdout line, plus the `ready` and `input` events.
//! Everything here is plain data and arithmetic so it is tested on any OS; the Windows calls
//! live in `win`.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::{Duration, Instant};

pub const PROTOCOL_VERSION: u32 = 1;
const MAX_COORDINATE: i32 = 100_000;
const MAX_SIZE: u32 = 100_000;
const MAX_KEY_LENGTH: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Modifier {
    Shift,
    Control,
    Alt,
    Meta,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MouseButton {
    Left,
    Right,
    Middle,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ButtonAction {
    Click,
    Down,
    Up,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum KeyAction {
    Press,
    Down,
    Up,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum InputEvent {
    Move {
        x: i32,
        y: i32,
    },
    Button {
        button: MouseButton,
        action: ButtonAction,
        #[serde(default)]
        count: Option<u8>,
        #[serde(default)]
        x: Option<i32>,
        #[serde(default)]
        y: Option<i32>,
    },
    /// Wheel notches; positive dy scrolls down, positive dx scrolls right.
    Scroll {
        x: i32,
        y: i32,
        dx: i32,
        dy: i32,
    },
    Key {
        key: String,
        modifiers: Vec<Modifier>,
        action: KeyAction,
    },
    Text {
        text: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
pub struct Region {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Request {
    Hello,
    Configure {
        ignore_pids: Vec<u32>,
    },
    Permissions,
    Apps,
    Frontmost,
    WindowAt {
        x: i32,
        y: i32,
    },
    Cursor,
    Capture {
        app_ids: Vec<String>,
        max_width: u32,
        max_height: u32,
        #[serde(default)]
        region: Option<Region>,
    },
    Input {
        event: InputEvent,
    },
    Watch {
        on: bool,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    PermissionDenied,
    ElevatedTarget,
    InvalidRequest,
    CaptureFailed,
    InputFailed,
    Unsupported,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HelperError {
    pub code: ErrorCode,
    pub message: String,
}

impl HelperError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

/// One stdin line: a request to run, a request to refuse, or nothing to answer (no usable id).
#[derive(Debug, PartialEq)]
pub enum Parsed {
    Request { id: i64, request: Request },
    Invalid { id: i64, message: String },
    Ignored,
}

pub fn parse_line(line: &str) -> Parsed {
    let Ok(Value::Object(mut object)) = serde_json::from_str::<Value>(line) else {
        return Parsed::Ignored;
    };
    let Some(id) = object.remove("id").and_then(|id| id.as_i64()) else {
        return Parsed::Ignored;
    };
    let invalid = |message: String| Parsed::Invalid { id, message };
    let op = object
        .get("op")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    match serde_json::from_value::<Request>(Value::Object(object)) {
        Ok(request) => match validate(&request) {
            Ok(()) => Parsed::Request { id, request },
            Err(message) => invalid(message),
        },
        Err(error) => invalid(format!("Bad {op:?} request: {error}")),
    }
}

fn check_coordinate(name: &str, value: i32) -> Result<(), String> {
    if value.abs() <= MAX_COORDINATE {
        Ok(())
    } else {
        Err(format!("{name} is out of range."))
    }
}

fn check_size(name: &str, value: u32) -> Result<(), String> {
    if (1..=MAX_SIZE).contains(&value) {
        Ok(())
    } else {
        Err(format!("{name} is out of range."))
    }
}

/// The range checks the schema in helperProtocol.ts makes, and the key name check.
fn validate(request: &Request) -> Result<(), String> {
    match request {
        Request::WindowAt { x, y } => {
            check_coordinate("x", *x)?;
            check_coordinate("y", *y)
        }
        Request::Capture {
            max_width,
            max_height,
            region,
            ..
        } => {
            check_size("maxWidth", *max_width)?;
            check_size("maxHeight", *max_height)?;
            if let Some(region) = region {
                check_coordinate("region.x", region.x)?;
                check_coordinate("region.y", region.y)?;
                check_size("region.width", region.width)?;
                check_size("region.height", region.height)?;
            }
            Ok(())
        }
        Request::Input { event } => match event {
            InputEvent::Move { x, y } | InputEvent::Scroll { x, y, .. } => {
                check_coordinate("x", *x)?;
                check_coordinate("y", *y)
            }
            InputEvent::Button { count, x, y, .. } => {
                if count.is_some_and(|count| !(1..=3).contains(&count)) {
                    return Err("count must be 1, 2 or 3.".into());
                }
                if x.is_some() != y.is_some() {
                    return Err("x and y go together.".into());
                }
                if let (Some(x), Some(y)) = (x, y) {
                    check_coordinate("x", *x)?;
                    check_coordinate("y", *y)?;
                }
                Ok(())
            }
            InputEvent::Key { key, .. } => {
                if key.is_empty() || key.chars().count() > MAX_KEY_LENGTH {
                    return Err("key must be 1 to 16 characters.".into());
                }
                match key_spec(key) {
                    Some(_) => Ok(()),
                    None => Err(format!(
                        "Unknown key {key:?}: use a key name or one printable character."
                    )),
                }
            }
            InputEvent::Text { .. } => Ok(()),
        },
        _ => Ok(()),
    }
}

/// A Windows virtual key, and whether it needs KEYEVENTF_EXTENDEDKEY.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VirtualKey {
    pub vk: u16,
    pub extended: bool,
}

const fn key(vk: u16) -> VirtualKey {
    VirtualKey {
        vk,
        extended: false,
    }
}

const fn extended(vk: u16) -> VirtualKey {
    VirtualKey { vk, extended: true }
}

/// Every name in `HELPER_KEY_NAMES`, with its virtual key code.
pub const NAMED_KEYS: &[(&str, VirtualKey)] = &[
    ("shift", key(0xA0)),         // VK_LSHIFT
    ("control", key(0xA2)),       // VK_LCONTROL
    ("alt", key(0xA4)),           // VK_LMENU
    ("meta", extended(0x5B)),     // VK_LWIN
    ("return", key(0x0D)),        // VK_RETURN
    ("escape", key(0x1B)),        // VK_ESCAPE
    ("tab", key(0x09)),           // VK_TAB
    ("space", key(0x20)),         // VK_SPACE
    ("backspace", key(0x08)),     // VK_BACK
    ("delete", extended(0x2E)),   // VK_DELETE
    ("up", extended(0x26)),       // VK_UP
    ("down", extended(0x28)),     // VK_DOWN
    ("left", extended(0x25)),     // VK_LEFT
    ("right", extended(0x27)),    // VK_RIGHT
    ("home", extended(0x24)),     // VK_HOME
    ("end", extended(0x23)),      // VK_END
    ("pageup", extended(0x21)),   // VK_PRIOR
    ("pagedown", extended(0x22)), // VK_NEXT
    ("f1", key(0x70)),
    ("f2", key(0x71)),
    ("f3", key(0x72)),
    ("f4", key(0x73)),
    ("f5", key(0x74)),
    ("f6", key(0x75)),
    ("f7", key(0x76)),
    ("f8", key(0x77)),
    ("f9", key(0x78)),
    ("f10", key(0x79)),
    ("f11", key(0x7A)),
    ("f12", key(0x7B)),
];

pub fn modifier_key(modifier: Modifier) -> VirtualKey {
    let name = match modifier {
        Modifier::Shift => "shift",
        Modifier::Control => "control",
        Modifier::Alt => "alt",
        Modifier::Meta => "meta",
    };
    named_key(name).expect("modifiers are named keys")
}

pub fn named_key(name: &str) -> Option<VirtualKey> {
    NAMED_KEYS
        .iter()
        .find(|(candidate, _)| *candidate == name)
        .map(|(_, key)| *key)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeySpec {
    Named(VirtualKey),
    /// Mapped through the keyboard layout (VkKeyScanW) when it is sent.
    Char(char),
}

pub fn key_spec(key: &str) -> Option<KeySpec> {
    if let Some(named) = named_key(key) {
        return Some(KeySpec::Named(named));
    }
    let mut chars = key.chars();
    match (chars.next(), chars.next()) {
        (Some(ch), None) if !ch.is_control() => Some(KeySpec::Char(ch)),
        _ => None,
    }
}

/// The modifiers in VkKeyScanW's high byte: 1 shift, 2 control, 4 alt.
pub fn layout_modifiers(shift_state: u8) -> Vec<Modifier> {
    [
        (1, Modifier::Shift),
        (2, Modifier::Control),
        (4, Modifier::Alt),
    ]
    .into_iter()
    .filter(|(bit, _)| shift_state & bit != 0)
    .map(|(_, modifier)| modifier)
    .collect()
}

/// `extra` added to `modifiers`, each once, in order.
pub fn merge_modifiers(modifiers: &[Modifier], extra: &[Modifier]) -> Vec<Modifier> {
    let mut merged = Vec::new();
    for modifier in modifiers.iter().chain(extra) {
        if !merged.contains(modifier) {
            merged.push(*modifier);
        }
    }
    merged
}

/// Key strokes for a press, a hold or a release: modifiers go down first and up last.
pub fn key_strokes(
    action: KeyAction,
    modifiers: &[VirtualKey],
    key: VirtualKey,
) -> Vec<(VirtualKey, bool)> {
    let mut strokes = Vec::new();
    if action != KeyAction::Up {
        strokes.extend(modifiers.iter().map(|modifier| (*modifier, false)));
        strokes.push((key, false));
    }
    if action != KeyAction::Down {
        strokes.push((key, true));
        strokes.extend(modifiers.iter().rev().map(|modifier| (*modifier, true)));
    }
    strokes
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TextStroke {
    /// One UTF-16 unit typed with KEYEVENTF_UNICODE.
    Unicode { unit: u16, up: bool },
    /// Line breaks are the Return key: a Unicode newline is not Enter to most apps.
    Return { up: bool },
}

pub fn text_strokes(text: &str) -> Vec<TextStroke> {
    let mut strokes = Vec::new();
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\r' || ch == '\n' {
            if ch == '\r' && chars.peek() == Some(&'\n') {
                chars.next();
            }
            strokes.push(TextStroke::Return { up: false });
            strokes.push(TextStroke::Return { up: true });
            continue;
        }
        let mut units = [0u16; 2];
        let units = ch.encode_utf16(&mut units);
        // A surrogate pair goes down together, then up together.
        strokes.extend(units.iter().map(|unit| TextStroke::Unicode {
            unit: *unit,
            up: false,
        }));
        strokes.extend(units.iter().map(|unit| TextStroke::Unicode {
            unit: *unit,
            up: true,
        }));
    }
    strokes
}

/// SendInput's absolute coordinate (0..=65535) that lands on pixel `value` of a virtual desktop
/// starting at `origin` and `size` pixels long. Windows maps it back as `n * size / 65536`.
pub fn normalize_absolute(value: i32, origin: i32, size: i32) -> i32 {
    let size = i64::from(size.max(1));
    let offset = (i64::from(value) - i64::from(origin)).clamp(0, size - 1);
    ((offset * 65_536 + size - 1) / size).min(65_535) as i32
}

/// Wheel notches as SendInput mouseData: 120 a notch, and positive dy (down) is negative.
pub fn wheel_delta(notches: i32, vertical: bool) -> i32 {
    let notches = notches.clamp(-1_000, 1_000) * 120;
    if vertical { -notches } else { notches }
}

/// The owner's own input, reported while `watch` is on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum OwnerInput {
    Mouse {
        dx: i32,
        dy: i32,
    },
    Button,
    Key {
        key: OwnerKey,
        modifiers: Vec<Modifier>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OwnerKey {
    Escape,
    Other,
}

pub const MOUSE_REPORT_INTERVAL: Duration = Duration::from_millis(30);

/// Turns hook positions into owner movement deltas, at most one report per interval. Every
/// position moves the baseline, injected or not, so the agent's own moves never count.
#[derive(Debug, Default)]
pub struct MouseMovement {
    last: Option<(i32, i32)>,
    pending: (i32, i32),
    last_report: Option<Instant>,
}

impl MouseMovement {
    pub fn observe(&mut self, x: i32, y: i32, owner: bool, now: Instant) -> Option<(i32, i32)> {
        if owner && let Some((last_x, last_y)) = self.last {
            self.pending.0 = self.pending.0.saturating_add(x - last_x);
            self.pending.1 = self.pending.1.saturating_add(y - last_y);
        }
        self.last = Some((x, y));
        let due = self
            .last_report
            .is_none_or(|at| now.duration_since(at) >= MOUSE_REPORT_INTERVAL);
        if due { self.take(now) } else { None }
    }

    /// Reports movement still held back by the interval; called from a timer.
    pub fn flush(&mut self, now: Instant) -> Option<(i32, i32)> {
        let due = self
            .last_report
            .is_none_or(|at| now.duration_since(at) >= MOUSE_REPORT_INTERVAL);
        if due { self.take(now) } else { None }
    }

    fn take(&mut self, now: Instant) -> Option<(i32, i32)> {
        if self.pending == (0, 0) {
            return None;
        }
        self.last_report = Some(now);
        Some(std::mem::take(&mut self.pending))
    }
}

#[derive(Serialize)]
pub struct HelloResult {
    pub protocol: u32,
    pub os: &'static str,
    pub version: &'static str,
}

#[derive(Serialize)]
pub struct Empty {}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionsResult {
    pub accessibility: bool,
    pub screen_recording: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct App {
    /// Lower-case executable file name, e.g. "chrome.exe".
    pub id: String,
    pub name: String,
    pub pid: u32,
}

#[derive(Serialize)]
pub struct AppsResult {
    pub apps: Vec<App>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct WindowInfo {
    pub app: Option<App>,
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub elevated: Option<bool>,
}

impl WindowInfo {
    pub const NONE: WindowInfo = WindowInfo {
        app: None,
        title: None,
        elevated: None,
    };
}

#[derive(Serialize)]
pub struct Point {
    pub x: i32,
    pub y: i32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureResult {
    pub mime_type: &'static str,
    pub data_base64: String,
    pub width: u32,
    pub height: u32,
    pub screen_width: u32,
    pub screen_height: u32,
}

#[derive(Serialize)]
struct ReadyLine {
    event: &'static str,
    protocol: u32,
    os: &'static str,
}

#[derive(Serialize)]
struct OkLine<'a> {
    id: i64,
    ok: bool,
    result: &'a Value,
}

#[derive(Serialize)]
struct ErrorLine<'a> {
    id: i64,
    ok: bool,
    error: &'a HelperError,
}

#[derive(Serialize)]
struct InputLine<'a> {
    event: &'static str,
    input: &'a OwnerInput,
}

fn to_line(value: &impl Serialize) -> String {
    serde_json::to_string(value).expect("protocol lines serialize")
}

pub fn ready_line() -> String {
    to_line(&ReadyLine {
        event: "ready",
        protocol: PROTOCOL_VERSION,
        os: "windows",
    })
}

pub fn answer_line(id: i64, answer: &Result<Value, HelperError>) -> String {
    match answer {
        Ok(result) => to_line(&OkLine {
            id,
            ok: true,
            result,
        }),
        Err(error) => to_line(&ErrorLine {
            id,
            ok: false,
            error,
        }),
    }
}

pub fn input_line(input: &OwnerInput) -> String {
    to_line(&InputLine {
        event: "input",
        input,
    })
}

pub fn result(value: impl Serialize) -> Result<Value, HelperError> {
    serde_json::to_value(value)
        .map_err(|error| HelperError::new(ErrorCode::InvalidRequest, error.to_string()))
}

/// The size an image of `width` × `height` is scaled to so it fits `max_width` × `max_height`,
/// never enlarged; rounded the way the app's fake helper rounds.
pub fn fit_size(width: u32, height: u32, max_width: u32, max_height: u32) -> (u32, u32) {
    let scale = (f64::from(max_width) / f64::from(width))
        .min(f64::from(max_height) / f64::from(height))
        .min(1.0);
    let scaled = |value: u32| ((f64::from(value) * scale).round() as u32).max(1);
    (scaled(width), scaled(height))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

impl Rect {
    pub fn right(&self) -> i32 {
        self.x.saturating_add(self.width)
    }

    pub fn bottom(&self) -> i32 {
        self.y.saturating_add(self.height)
    }

    pub fn contains(&self, x: i32, y: i32) -> bool {
        x >= self.x && y >= self.y && x < self.right() && y < self.bottom()
    }

    pub fn intersect(&self, other: &Rect) -> Option<Rect> {
        let x = self.x.max(other.x);
        let y = self.y.max(other.y);
        let right = self.right().min(other.right());
        let bottom = self.bottom().min(other.bottom());
        (right > x && bottom > y).then_some(Rect {
            x,
            y,
            width: right - x,
            height: bottom - y,
        })
    }
}

/// One captured window: BGRA rows whose first pixel sits at `origin` on screen. Only the part
/// inside `clip` (the window's visible frame) is drawn.
#[derive(Clone, Copy)]
pub struct Layer<'a> {
    pub origin: (i32, i32),
    pub width: i32,
    pub height: i32,
    pub stride: usize,
    pub pixels: &'a [u8],
    pub clip: Rect,
    /// Alpha is meaningless (PrintWindow) rather than premultiplied (Windows.Graphics.Capture).
    pub opaque: bool,
}

/// Draws `layers`, back to front, onto a black RGB canvas covering `canvas` in screen
/// coordinates. Nothing but these layers reaches the image.
pub fn compose(canvas: Rect, layers: &[Layer]) -> Vec<u8> {
    let canvas_width = canvas.width.max(0) as usize;
    let mut out = vec![0u8; canvas_width * canvas.height.max(0) as usize * 3];
    for layer in layers {
        let source = Rect {
            x: layer.origin.0,
            y: layer.origin.1,
            width: layer.width,
            height: layer.height,
        };
        let Some(area) = source
            .intersect(&layer.clip)
            .and_then(|visible| visible.intersect(&canvas))
        else {
            continue;
        };
        for y in area.y..area.bottom() {
            let src_row = (y - source.y) as usize * layer.stride;
            let dst_row = (y - canvas.y) as usize * canvas_width;
            for x in area.x..area.right() {
                let src = src_row + (x - source.x) as usize * 4;
                let Some(pixel) = layer.pixels.get(src..src + 4) else {
                    continue;
                };
                let dst = (dst_row + (x - canvas.x) as usize) * 3;
                let [b, g, r, a] = [pixel[0], pixel[1], pixel[2], pixel[3]];
                if layer.opaque || a == 255 {
                    out[dst..dst + 3].copy_from_slice(&[r, g, b]);
                } else if a > 0 {
                    let keep = u16::from(255 - a);
                    for (channel, value) in out[dst..dst + 3].iter_mut().zip([r, g, b]) {
                        let blended = u16::from(value) + (u16::from(*channel) * keep + 127) / 255;
                        *channel = blended.min(255) as u8;
                    }
                }
            }
        }
    }
    out
}

/// Box-filter downscale of an RGB image; returns the input unchanged when the size is equal.
pub fn scale_rgb(
    pixels: Vec<u8>,
    width: u32,
    height: u32,
    to_width: u32,
    to_height: u32,
) -> Vec<u8> {
    if (width, height) == (to_width, to_height) {
        return pixels;
    }
    let (width, height) = (width as usize, height as usize);
    let (to_width, to_height) = (to_width as usize, to_height as usize);
    let span = |index: usize, from: usize, to: usize| {
        let start = index * from / to;
        let end = ((index + 1) * from / to).max(start + 1).min(from);
        start..end
    };
    let mut out = vec![0u8; to_width * to_height * 3];
    for out_y in 0..to_height {
        let rows = span(out_y, height, to_height);
        for out_x in 0..to_width {
            let columns = span(out_x, width, to_width);
            let mut sum = [0u32; 3];
            for y in rows.clone() {
                for x in columns.clone() {
                    let at = (y * width + x) * 3;
                    for channel in 0..3 {
                        sum[channel] += u32::from(pixels[at + channel]);
                    }
                }
            }
            let count = (rows.len() * columns.len()) as u32;
            let at = (out_y * to_width + out_x) * 3;
            for channel in 0..3 {
                out[at + channel] = ((sum[channel] + count / 2) / count) as u8;
            }
        }
    }
    out
}

pub fn encode_png(rgb: &[u8], width: u32, height: u32) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    let mut encoder = png::Encoder::new(&mut bytes, width, height);
    encoder.set_color(png::ColorType::Rgb);
    encoder.set_depth(png::BitDepth::Eight);
    encoder.set_compression(png::Compression::Fast);
    let mut writer = encoder.write_header().map_err(|error| error.to_string())?;
    writer
        .write_image_data(rgb)
        .map_err(|error| error.to_string())?;
    writer.finish().map_err(|error| error.to_string())?;
    Ok(bytes)
}

/// The capture area in screen coordinates: the requested region, or the whole main display.
pub fn capture_area(screen_width: u32, screen_height: u32, region: Option<Region>) -> Rect {
    match region {
        Some(region) => Rect {
            x: region.x,
            y: region.y,
            width: region.width as i32,
            height: region.height as i32,
        },
        None => Rect {
            x: 0,
            y: 0,
            width: screen_width as i32,
            height: screen_height as i32,
        },
    }
}

/// Composes, scales and encodes a capture answer.
pub fn capture_result(
    area: Rect,
    layers: &[Layer],
    max_width: u32,
    max_height: u32,
    screen: (u32, u32),
) -> Result<CaptureResult, String> {
    use base64::Engine as _;
    let (width, height) = (area.width as u32, area.height as u32);
    let (to_width, to_height) = fit_size(width, height, max_width, max_height);
    let rgb = scale_rgb(compose(area, layers), width, height, to_width, to_height);
    let png = encode_png(&rgb, to_width, to_height)?;
    Ok(CaptureResult {
        mime_type: "image/png",
        data_base64: base64::engine::general_purpose::STANDARD.encode(png),
        width: to_width,
        height: to_height,
        screen_width: screen.0,
        screen_height: screen.1,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixtures() -> Value {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../host-control-protocol/fixtures.json"
        );
        serde_json::from_str(&std::fs::read_to_string(path).expect("fixtures.json"))
            .expect("fixtures.json parses")
    }

    fn fixture_lines() -> Vec<Value> {
        fixtures()["lines"].as_array().unwrap().clone()
    }

    /// Same keys at every level and the same JSON type for every value.
    fn same_shape(a: &Value, b: &Value) -> bool {
        match (a, b) {
            (Value::Object(a), Value::Object(b)) => {
                a.len() == b.len()
                    && a.iter().all(|(key, value)| {
                        b.get(key).is_some_and(|other| same_shape(value, other))
                    })
            }
            (Value::Array(a), Value::Array(b)) => {
                a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same_shape(a, b))
            }
            (Value::Number(a), Value::Number(b)) => a.is_i64() == b.is_i64(),
            _ => std::mem::discriminant(a) == std::mem::discriminant(b),
        }
    }

    fn parsed(line: &str) -> Value {
        serde_json::from_str(line).unwrap()
    }

    #[test]
    fn every_fixture_request_parses() {
        for request in fixtures()["requests"].as_array().unwrap() {
            let line = request.to_string();
            match parse_line(&line) {
                Parsed::Request { id, .. } => assert_eq!(Some(id), request["id"].as_i64()),
                other => panic!("{line} did not parse: {other:?}"),
            }
        }
    }

    #[test]
    fn fixture_requests_decode_to_the_expected_values() {
        let requests: Vec<Request> = fixtures()["requests"]
            .as_array()
            .unwrap()
            .iter()
            .map(|request| match parse_line(&request.to_string()) {
                Parsed::Request { request, .. } => request,
                other => panic!("{other:?}"),
            })
            .collect();
        assert_eq!(
            requests[1],
            Request::Configure {
                ignore_pids: vec![4242]
            }
        );
        assert_eq!(
            requests[8],
            Request::Capture {
                app_ids: vec!["chrome.exe".into()],
                max_width: 1280,
                max_height: 800,
                region: Some(Region {
                    x: 100,
                    y: 50,
                    width: 400,
                    height: 300
                }),
            }
        );
        assert_eq!(
            requests[10],
            Request::Input {
                event: InputEvent::Button {
                    button: MouseButton::Left,
                    action: ButtonAction::Click,
                    count: Some(2),
                    x: Some(10),
                    y: Some(20),
                }
            }
        );
        assert_eq!(
            requests[13],
            Request::Input {
                event: InputEvent::Key {
                    key: "l".into(),
                    modifiers: vec![Modifier::Meta],
                    action: KeyAction::Press,
                }
            }
        );
        assert_eq!(requests[16], Request::Watch { on: true });
    }

    #[test]
    fn every_line_this_helper_prints_matches_the_fixtures() {
        let lines = fixture_lines();
        let app = |id: &str, name: &str, pid| App {
            id: id.into(),
            name: name.into(),
            pid,
        };
        let ok = |id, value: Result<Value, HelperError>| parsed(&answer_line(id, &value));
        let produced = [
            parsed(&ready_line()),
            ok(
                1,
                result(HelloResult {
                    protocol: 1,
                    os: "windows",
                    version: "1.0.0",
                }),
            ),
            ok(2, result(Empty {})),
            ok(
                3,
                result(PermissionsResult {
                    accessibility: true,
                    screen_recording: false,
                }),
            ),
            ok(
                4,
                result(AppsResult {
                    apps: vec![app("com.apple.Safari", "Safari", 501)],
                }),
            ),
            ok(
                5,
                result(WindowInfo {
                    app: Some(app("chrome.exe", "Google Chrome", 77)),
                    title: Some("Docs".into()),
                    elevated: Some(false),
                }),
            ),
            ok(6, result(WindowInfo::NONE)),
            ok(7, result(Point { x: 12, y: 34 })),
            ok(
                8,
                result(CaptureResult {
                    mime_type: "image/png",
                    data_base64: "iVBORw0KGgo=".into(),
                    width: 1280,
                    height: 800,
                    screen_width: 1512,
                    screen_height: 945,
                }),
            ),
            ok(
                9,
                Err(HelperError::new(
                    ErrorCode::PermissionDenied,
                    "Screen Recording is off.",
                )),
            ),
            ok(
                10,
                Err(HelperError::new(
                    ErrorCode::ElevatedTarget,
                    "That window runs as administrator.",
                )),
            ),
            parsed(&input_line(&OwnerInput::Mouse { dx: 3, dy: -4 })),
            parsed(&input_line(&OwnerInput::Button)),
            parsed(&input_line(&OwnerInput::Key {
                key: OwnerKey::Escape,
                modifiers: vec![],
            })),
            parsed(&input_line(&OwnerInput::Key {
                key: OwnerKey::Escape,
                modifiers: vec![Modifier::Shift, Modifier::Meta],
            })),
            parsed(&input_line(&OwnerInput::Key {
                key: OwnerKey::Other,
                modifiers: vec![Modifier::Control],
            })),
        ];
        assert_eq!(produced.len(), lines.len());
        for (index, (ours, theirs)) in produced.iter().zip(&lines).enumerate() {
            assert!(same_shape(ours, theirs), "line {index}: {ours} vs {theirs}");
            // The ready line names this OS; everything else is the fixture value for value.
            if index != 0 {
                assert_eq!(ours, theirs, "line {index}");
            }
        }
        assert_eq!(
            parsed(&ready_line()),
            serde_json::json!({"event": "ready", "protocol": 1, "os": "windows"})
        );
    }

    fn typescript_list(name: &str) -> Vec<String> {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../apps/desktop/src/hostControl/helperProtocol.ts"
        );
        let source = std::fs::read_to_string(path).expect("helperProtocol.ts");
        let start = source.find(name).expect("list in helperProtocol.ts");
        let body = &source[start..];
        let body = &body[body.find('[').unwrap() + 1..body.find(']').unwrap()];
        body.split(',')
            .map(|item| item.trim().trim_matches('"').to_owned())
            .filter(|item| !item.is_empty())
            .collect()
    }

    #[test]
    fn every_key_name_in_the_contract_is_mapped() {
        let names = typescript_list("HELPER_KEY_NAMES = [");
        assert_eq!(names.len(), 30);
        let ours: Vec<&str> = NAMED_KEYS.iter().map(|(name, _)| *name).collect();
        assert_eq!(ours, names);
    }

    #[test]
    fn error_codes_match_the_contract() {
        let codes = typescript_list("HELPER_ERROR_CODES = [");
        let ours: Vec<String> = [
            ErrorCode::PermissionDenied,
            ErrorCode::ElevatedTarget,
            ErrorCode::InvalidRequest,
            ErrorCode::CaptureFailed,
            ErrorCode::InputFailed,
            ErrorCode::Unsupported,
        ]
        .iter()
        .map(|code| {
            serde_json::to_value(code)
                .unwrap()
                .as_str()
                .unwrap()
                .to_owned()
        })
        .collect();
        assert_eq!(ours, codes);
    }

    #[test]
    fn requests_without_an_id_are_not_answered() {
        assert_eq!(parse_line("not json"), Parsed::Ignored);
        assert_eq!(parse_line(r#"{"op":"hello"}"#), Parsed::Ignored);
        assert_eq!(parse_line(r#"{"id":"1","op":"hello"}"#), Parsed::Ignored);
        assert_eq!(parse_line("[1]"), Parsed::Ignored);
    }

    #[test]
    fn bad_requests_with_an_id_are_invalid() {
        let invalid = |line: &str| matches!(parse_line(line), Parsed::Invalid { id: 7, .. });
        assert!(invalid(r#"{"id":7,"op":"nope"}"#));
        assert!(invalid(r#"{"id":7}"#));
        assert!(invalid(r#"{"id":7,"op":"windowAt","x":1}"#));
        assert!(invalid(r#"{"id":7,"op":"windowAt","x":1.5,"y":2}"#));
        assert!(invalid(r#"{"id":7,"op":"windowAt","x":100001,"y":2}"#));
        assert!(invalid(
            r#"{"id":7,"op":"capture","appIds":[],"maxWidth":0,"maxHeight":10}"#
        ));
        assert!(invalid(
            r#"{"id":7,"op":"input","event":{"type":"button","button":"left","action":"click","count":4}}"#
        ));
        assert!(invalid(
            r#"{"id":7,"op":"input","event":{"type":"button","button":"left","action":"click","x":4}}"#
        ));
        assert!(invalid(
            r#"{"id":7,"op":"input","event":{"type":"key","key":"nosuchkey","modifiers":[],"action":"press"}}"#
        ));
        assert!(invalid(
            r#"{"id":7,"op":"input","event":{"type":"key","key":"a","modifiers":["hyper"],"action":"press"}}"#
        ));
        assert!(invalid(r#"{"id":7,"op":"configure","ignorePids":[-1]}"#));
    }

    #[test]
    fn keys_are_names_or_one_printable_character() {
        assert_eq!(key_spec("escape"), Some(KeySpec::Named(key(0x1B))));
        assert_eq!(key_spec("meta"), Some(KeySpec::Named(extended(0x5B))));
        assert_eq!(key_spec("l"), Some(KeySpec::Char('l')));
        assert_eq!(key_spec("ö"), Some(KeySpec::Char('ö')));
        assert_eq!(key_spec("ab"), None);
        assert_eq!(key_spec("\n"), None);
        assert_eq!(key_spec("Escape"), None);
    }

    #[test]
    fn layout_modifiers_decode_the_shift_state() {
        assert_eq!(layout_modifiers(0), vec![]);
        assert_eq!(layout_modifiers(1), vec![Modifier::Shift]);
        assert_eq!(layout_modifiers(6), vec![Modifier::Control, Modifier::Alt]);
        assert_eq!(
            merge_modifiers(&[Modifier::Meta, Modifier::Shift], &[Modifier::Shift]),
            vec![Modifier::Meta, Modifier::Shift]
        );
    }

    #[test]
    fn key_strokes_hold_modifiers_around_the_key() {
        let shift = modifier_key(Modifier::Shift);
        let control = modifier_key(Modifier::Control);
        let a = key(0x41);
        assert_eq!(
            key_strokes(KeyAction::Press, &[control, shift], a),
            vec![
                (control, false),
                (shift, false),
                (a, false),
                (a, true),
                (shift, true),
                (control, true)
            ]
        );
        assert_eq!(
            key_strokes(KeyAction::Down, &[shift], a),
            vec![(shift, false), (a, false)]
        );
        assert_eq!(
            key_strokes(KeyAction::Up, &[shift], a),
            vec![(a, true), (shift, true)]
        );
    }

    #[test]
    fn text_is_typed_as_unicode_units_with_returns_for_line_breaks() {
        let down = |unit| TextStroke::Unicode { unit, up: false };
        let up = |unit| TextStroke::Unicode { unit, up: true };
        let ret = |up| TextStroke::Return { up };
        assert_eq!(text_strokes("ö"), vec![down(0xF6), up(0xF6)]);
        // U+1F600 is the surrogate pair D83D DE00.
        assert_eq!(
            text_strokes("😀"),
            vec![down(0xD83D), down(0xDE00), up(0xD83D), up(0xDE00)]
        );
        assert_eq!(
            text_strokes("a\r\nb\n"),
            vec![
                down(0x61),
                up(0x61),
                ret(false),
                ret(true),
                down(0x62),
                up(0x62),
                ret(false),
                ret(true)
            ]
        );
        assert_eq!(text_strokes(""), vec![]);
    }

    #[test]
    fn absolute_coordinates_land_on_the_requested_pixel() {
        for (origin, size) in [(0, 1920), (-1280, 3200), (0, 3840), (0, 1366), (0, 1)] {
            for value in origin..origin + size {
                let normalized = normalize_absolute(value, origin, size);
                assert!((0..=65_535).contains(&normalized));
                let back = i64::from(normalized) * i64::from(size) / 65_536;
                assert_eq!(
                    back + i64::from(origin),
                    i64::from(value),
                    "{value} on {size}"
                );
            }
        }
        assert_eq!(normalize_absolute(-5, 0, 1920), 0);
        assert_eq!(
            normalize_absolute(5000, 0, 1920),
            normalize_absolute(1919, 0, 1920)
        );
    }

    #[test]
    fn wheel_deltas_scroll_down_for_positive_dy() {
        assert_eq!(wheel_delta(3, true), -360);
        assert_eq!(wheel_delta(-1, true), 120);
        assert_eq!(wheel_delta(2, false), 240);
        assert_eq!(wheel_delta(i32::MAX, true), -120_000);
    }

    #[test]
    fn mouse_movement_counts_only_the_owner_and_is_throttled() {
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        let mut movement = MouseMovement::default();
        assert_eq!(movement.observe(100, 100, true, at(0)), None);
        assert_eq!(movement.observe(103, 96, true, at(1)), Some((3, -4)));
        // Held back by the interval, then reported together.
        assert_eq!(movement.observe(104, 96, true, at(5)), None);
        assert_eq!(movement.observe(106, 97, true, at(10)), None);
        assert_eq!(movement.flush(at(20)), None);
        assert_eq!(movement.flush(at(31)), Some((3, 1)));
        assert_eq!(movement.flush(at(80)), None);
        // The agent's move shifts the baseline without counting.
        assert_eq!(movement.observe(500, 500, false, at(100)), None);
        assert_eq!(movement.observe(501, 500, true, at(101)), Some((1, 0)));
    }

    #[test]
    fn fit_size_scales_down_only() {
        assert_eq!(fit_size(1920, 1080, 1280, 800), (1280, 720));
        assert_eq!(fit_size(1512, 945, 1280, 800), (1280, 800));
        assert_eq!(fit_size(400, 300, 1280, 800), (400, 300));
        assert_eq!(fit_size(3000, 10, 100, 100), (100, 1));
    }

    fn solid(width: i32, height: i32, bgra: [u8; 4]) -> Vec<u8> {
        bgra.repeat((width * height) as usize)
    }

    fn pixel(image: &[u8], width: i32, x: i32, y: i32) -> [u8; 3] {
        let at = ((y * width + x) * 3) as usize;
        [image[at], image[at + 1], image[at + 2]]
    }

    #[test]
    fn compose_draws_only_the_layers_onto_black() {
        let canvas = Rect {
            x: 0,
            y: 0,
            width: 10,
            height: 10,
        };
        let red = solid(4, 4, [0, 0, 255, 255]);
        let blue = solid(4, 4, [255, 0, 0, 255]);
        let layer = |origin, pixels: &'static [u8]| Layer {
            origin,
            width: 4,
            height: 4,
            stride: 16,
            pixels,
            clip: Rect {
                x: origin.0,
                y: origin.1,
                width: 4,
                height: 4,
            },
            opaque: false,
        };
        let red: &'static [u8] = red.leak();
        let blue: &'static [u8] = blue.leak();
        // Back to front: blue lands on top of red where they overlap.
        let image = compose(canvas, &[layer((1, 1), red), layer((3, 3), blue)]);
        assert_eq!(pixel(&image, 10, 0, 0), [0, 0, 0]);
        assert_eq!(pixel(&image, 10, 1, 1), [255, 0, 0]);
        assert_eq!(pixel(&image, 10, 3, 3), [0, 0, 255]);
        assert_eq!(pixel(&image, 10, 6, 6), [0, 0, 255]);
        assert_eq!(pixel(&image, 10, 7, 7), [0, 0, 0]);
        assert_eq!(pixel(&image, 10, 9, 0), [0, 0, 0]);
    }

    #[test]
    fn compose_clips_to_the_frame_and_the_canvas() {
        let pixels = solid(6, 6, [0, 255, 0, 255]);
        // PrintWindow-style: the buffer is bigger than the visible frame, and alpha is zero.
        let mut transparent = pixels.clone();
        transparent
            .iter_mut()
            .skip(3)
            .step_by(4)
            .for_each(|a| *a = 0);
        let layer = Layer {
            origin: (-2, -2),
            width: 6,
            height: 6,
            stride: 24,
            pixels: &transparent,
            clip: Rect {
                x: -1,
                y: -1,
                width: 4,
                height: 4,
            },
            opaque: true,
        };
        let canvas = Rect {
            x: 0,
            y: 0,
            width: 5,
            height: 5,
        };
        let image = compose(canvas, &[layer]);
        assert_eq!(pixel(&image, 5, 0, 0), [0, 255, 0]);
        assert_eq!(pixel(&image, 5, 2, 2), [0, 255, 0]);
        assert_eq!(pixel(&image, 5, 3, 3), [0, 0, 0]);
        // A region canvas starts at its own origin.
        let region = Rect {
            x: 3,
            y: 3,
            width: 2,
            height: 2,
        };
        let layer = Layer {
            clip: Rect {
                x: -2,
                y: -2,
                width: 6,
                height: 6,
            },
            ..layer
        };
        let image = compose(region, &[layer]);
        assert_eq!(pixel(&image, 2, 0, 0), [0, 255, 0]);
        assert_eq!(pixel(&image, 2, 1, 1), [0, 0, 0]);
    }

    #[test]
    fn compose_blends_premultiplied_alpha() {
        let half = [0, 0, 128, 128]; // half-transparent red, premultiplied
        let base = solid(1, 1, [255, 255, 255, 255]);
        let top = half.to_vec();
        let rect = Rect {
            x: 0,
            y: 0,
            width: 1,
            height: 1,
        };
        let layer = |pixels| Layer {
            origin: (0, 0),
            width: 1,
            height: 1,
            stride: 4,
            pixels,
            clip: rect,
            opaque: false,
        };
        let image = compose(rect, &[layer(&base), layer(&top)]);
        assert_eq!(pixel(&image, 1, 0, 0), [255, 127, 127]);
    }

    #[test]
    fn scale_rgb_averages_boxes() {
        let image = vec![
            0, 0, 0, 100, 100, 100, //
            200, 200, 200, 40, 40, 40,
        ];
        assert_eq!(scale_rgb(image.clone(), 2, 2, 2, 2), image);
        assert_eq!(scale_rgb(image, 2, 2, 1, 1), vec![85, 85, 85]);
        let wide = vec![10u8; 7 * 3 * 3];
        assert_eq!(scale_rgb(wide, 7, 3, 3, 1), vec![10u8; 9]);
    }

    #[test]
    fn capture_result_is_a_png_of_the_fitted_size() {
        use base64::Engine as _;
        let area = capture_area(1920, 1080, None);
        let pixels = solid(100, 50, [0, 0, 255, 255]);
        let layer = Layer {
            origin: (10, 10),
            width: 100,
            height: 50,
            stride: 400,
            pixels: &pixels,
            clip: Rect {
                x: 10,
                y: 10,
                width: 100,
                height: 50,
            },
            opaque: false,
        };
        let shot = capture_result(area, &[layer], 1280, 800, (1920, 1080)).unwrap();
        assert_eq!((shot.width, shot.height), (1280, 720));
        assert_eq!((shot.screen_width, shot.screen_height), (1920, 1080));
        let png = base64::engine::general_purpose::STANDARD
            .decode(&shot.data_base64)
            .unwrap();
        let decoder = png::Decoder::new(std::io::Cursor::new(png));
        let mut reader = decoder.read_info().unwrap();
        let mut buffer = vec![0; reader.output_buffer_size().unwrap()];
        let info = reader.next_frame(&mut buffer).unwrap();
        assert_eq!((info.width, info.height), (1280, 720));
        // A pixel well inside the red window, and one outside it.
        let at = |x: usize, y: usize| &buffer[(y * 1280 + x) * 3..(y * 1280 + x) * 3 + 3];
        assert_eq!(at(30, 20), &[255, 0, 0]);
        assert_eq!(at(600, 400), &[0, 0, 0]);
        let region = capture_area(
            1920,
            1080,
            Some(Region {
                x: 100,
                y: 50,
                width: 400,
                height: 300,
            }),
        );
        let zoomed = capture_result(region, &[], 1280, 800, (1920, 1080)).unwrap();
        assert_eq!((zoomed.width, zoomed.height), (400, 300));
    }
}
