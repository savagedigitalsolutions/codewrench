//! Working by name: the requests and answers of `HelperHandsRequest` in
//! `apps/desktop/src/hostControl/helperProtocol.ts`, and the limits the contract puts on them.
//! `decide` holds the choices made about them; the Windows calls live in `win`.

use serde::{Deserialize, Serialize};

use crate::protocol::{App, MAX_FIELD_UNITS, Rect};

pub const MAX_NAME_UNITS: usize = 256;
pub const MAX_TITLE_UNITS: usize = 1_024;
pub const MAX_ADDRESS_UNITS: usize = 2_048;
const MAX_TARGET_UNITS: usize = 4_096;
const MAX_ELEMENTS: usize = 400;
const MAX_MENU_STEPS: usize = 6;
const MAX_ID_UNITS: usize = 64;
pub const MAX_LAUNCH_ID_UNITS: usize = 512;
const MAX_WINDOW_APPS: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    Button,
    Link,
    TextField,
    TextArea,
    Checkbox,
    Radio,
    Menu,
    MenuItem,
    Tab,
    List,
    ListItem,
    Row,
    Cell,
    ComboBox,
    Slider,
    Image,
    Heading,
    Text,
    Group,
    Toolbar,
    Window,
    WebArea,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Action {
    Press,
    Focus,
    SetText,
    ShowMenu,
    Expand,
    Select,
    ScrollIntoView,
}

/// What the caller believes a ref to be. Anything else is `stale_element`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Expect {
    pub role: Role,
    pub name: String,
}

/// One element of one snapshot, in the process the caller was allowed to touch.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    pub pid: u32,
    pub app_id: String,
    pub snapshot: String,
    #[serde(rename = "ref")]
    pub reference: String,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum HandsRequest {
    Elements {
        pid: u32,
        app_id: String,
        #[serde(default)]
        window_id: Option<String>,
        #[serde(default)]
        query: Option<String>,
        max: usize,
    },
    Element {
        #[serde(flatten)]
        target: Target,
    },
    Act {
        #[serde(flatten)]
        target: Target,
        expect: Expect,
        action: Action,
    },
    SetText {
        #[serde(flatten)]
        target: Target,
        expect: Expect,
        expected: String,
        text: String,
    },
    Menu {
        pid: u32,
        app_id: String,
        path: Vec<String>,
    },
    Assist {
        pid: u32,
        app_id: String,
        on: bool,
    },
    PageAddress {
        pid: u32,
        app_id: String,
        #[serde(default)]
        window_id: Option<String>,
    },
    InstalledApps {
        #[serde(default)]
        query: Option<String>,
    },
    LaunchApp {
        launch_id: String,
    },
    OpenTarget {
        target: String,
        #[serde(default)]
        app_id: Option<String>,
    },
    Windows {
        app_ids: Vec<String>,
    },
    FocusWindow {
        pid: u32,
        app_id: String,
        window_id: String,
    },
    Displays,
}

/// True for an `op` that is parsed as a `HandsRequest`.
pub fn is_hands_op(op: &str) -> bool {
    matches!(
        op,
        "elements"
            | "element"
            | "act"
            | "setText"
            | "menu"
            | "assist"
            | "pageAddress"
            | "installedApps"
            | "launchApp"
            | "openTarget"
            | "windows"
            | "focusWindow"
            | "displays"
    )
}

pub fn units(text: &str) -> usize {
    text.encode_utf16().count()
}

fn within(text: &str, max: usize) -> bool {
    units(text) <= max && !text.contains('\0')
}

fn check(valid: bool, message: &'static str) -> Result<(), &'static str> {
    valid.then_some(()).ok_or(message)
}

fn check_id(id: &str, max: usize) -> Result<(), &'static str> {
    check(
        !id.trim().is_empty() && within(id, max),
        "An id is missing or too long.",
    )
}

fn check_process(pid: u32, app_id: &str) -> Result<(), &'static str> {
    check(
        pid != 0 && pid <= i32::MAX as u32 && !app_id.trim().is_empty() && within(app_id, 256),
        "An exact process is required.",
    )
}

fn check_target(target: &Target) -> Result<(), &'static str> {
    check_process(target.pid, &target.app_id)?;
    check_id(&target.snapshot, MAX_ID_UNITS)?;
    check_id(&target.reference, MAX_ID_UNITS)
}

/// Leaving the window out means the front one; naming one badly does not.
fn check_window(window_id: &Option<String>) -> Result<(), &'static str> {
    window_id
        .as_ref()
        .map_or(Ok(()), |id| check_id(id, MAX_ID_UNITS))
}

fn check_query(query: &Option<String>) -> Result<(), &'static str> {
    check(
        query.as_deref().is_none_or(|query| within(query, 256)),
        "query is too long.",
    )
}

/// The limits of the schema in helperProtocol.ts. No message repeats what was sent.
pub fn validate(request: &HandsRequest) -> Result<(), &'static str> {
    match request {
        HandsRequest::Elements {
            pid,
            app_id,
            window_id,
            query,
            max,
        } => {
            check_process(*pid, app_id)?;
            check_window(window_id)?;
            check_query(query)?;
            check((1..=MAX_ELEMENTS).contains(max), "max must be 1 to 400.")
        }
        HandsRequest::Element { target } => check_target(target),
        HandsRequest::Act {
            target,
            expect,
            action,
        } => {
            check_target(target)?;
            check(within(&expect.name, 256), "The expected name is too long.")?;
            check(*action != Action::SetText, "Text goes through setText.")
        }
        HandsRequest::SetText {
            target,
            expect,
            expected,
            text,
        } => {
            check_target(target)?;
            check(within(&expect.name, 256), "The expected name is too long.")?;
            check(
                within(expected, MAX_FIELD_UNITS) && within(text, MAX_FIELD_UNITS),
                "The text is too long.",
            )
        }
        HandsRequest::Menu { pid, app_id, path } => {
            check_process(*pid, app_id)?;
            check(
                (1..=MAX_MENU_STEPS).contains(&path.len())
                    && path
                        .iter()
                        .all(|step| !step.trim().is_empty() && within(step, 256)),
                "A menu path has 1 to 6 names.",
            )
        }
        HandsRequest::Assist { pid, app_id, .. } => check_process(*pid, app_id),
        HandsRequest::PageAddress {
            pid,
            app_id,
            window_id,
        } => {
            check_process(*pid, app_id)?;
            check_window(window_id)
        }
        HandsRequest::InstalledApps { query } => check_query(query),
        HandsRequest::LaunchApp { launch_id } => check_id(launch_id, MAX_LAUNCH_ID_UNITS),
        HandsRequest::OpenTarget { target, app_id } => {
            check(
                !target.is_empty() && within(target, MAX_TARGET_UNITS),
                "The target is missing or too long.",
            )?;
            app_id.as_ref().map_or(Ok(()), |id| check_id(id, 256))
        }
        HandsRequest::Windows { app_ids } => check(
            app_ids.len() <= MAX_WINDOW_APPS && app_ids.iter().all(|id| within(id, 256)),
            "Too many apps.",
        ),
        HandsRequest::FocusWindow {
            pid,
            app_id,
            window_id,
        } => {
            check_process(*pid, app_id)?;
            check_id(window_id, MAX_ID_UNITS)
        }
        HandsRequest::Displays => Ok(()),
    }
}

/// A place on screen inside the range the contract allows.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Bounds {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

impl From<Rect> for Bounds {
    fn from(rect: Rect) -> Self {
        Bounds {
            x: rect.x.clamp(-100_000, 100_000),
            y: rect.y.clamp(-100_000, 100_000),
            width: rect.width.clamp(0, 100_000),
            height: rect.height.clamp(0, 100_000),
        }
    }
}

/// Made by `decide`, which keeps the rules about password fields and cut values.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Element {
    #[serde(rename = "ref")]
    pub reference: String,
    pub role: Role,
    pub name: String,
    pub bounds: Bounds,
    pub enabled: bool,
    pub focused: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checked: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selected: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expanded: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub secure: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value_length: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub access_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link_scheme: Option<String>,
    pub actions: Vec<Action>,
}

/// The contract also has `keyTips`, for the letters Office shows over its buttons. Windows has no
/// sign for them that can be relied on, so this helper leaves it out.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub snapshot: String,
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub address: Option<String>,
    pub elements: Vec<Element>,
    pub truncated: bool,
    /// Whether the window's thread is in menu mode or has a popup menu open, which can be another
    /// window's of that thread. Menus an app draws itself do not count; those are listed as menus.
    /// None when that is not known.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub menu_mode: Option<bool>,
}

/// `element` is null when the action made it go away, as a dialog's button does.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ActResult {
    pub element: Option<Element>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct AssistResult {
    pub on: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct AddressResult {
    pub address: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledApp {
    pub launch_id: String,
    pub name: String,
    pub app_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub program: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct InstalledAppsResult {
    pub apps: Vec<InstalledApp>,
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct OpenResult {
    pub app: Option<App>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowEntry {
    pub window_id: String,
    pub pid: u32,
    pub app_id: String,
    pub app_name: String,
    pub title: Option<String>,
    pub bounds: Bounds,
    pub focused: bool,
    pub minimized: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct WindowsResult {
    pub windows: Vec<WindowEntry>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Display {
    pub display_id: String,
    pub main: bool,
    pub bounds: Bounds,
    /// Always 1 on Windows: input and captures both use physical pixels.
    pub scale: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DisplaysResult {
    pub displays: Vec<Display>,
}
