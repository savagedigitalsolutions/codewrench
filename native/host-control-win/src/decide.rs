//! The choices behind working by name that need no operating system: what of a window is listed,
//! whether an element is still the one the caller means, whether a field may be written, and
//! which menu item, page or program a name stands for.

use std::collections::VecDeque;
use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::time::Duration;

use unicode_normalization::UnicodeNormalization;

use crate::hands::{Action, Bounds, Element, Expect, HandsRequest, MAX_NAME_UNITS, Role, units};
use crate::permit::{self, Permit};
use crate::protocol::{
    ErrorCode, HelperError, InputEvent, KeyAction, MAX_FIELD_UNITS, Modifier, Request,
};

/// A listed value is cut here; reading the one element gives the rest.
const MAX_LISTED_VALUE_UNITS: usize = 1_000;
/// Names and values of one listing together.
const MAX_LISTING_UNITS: usize = 60_000;

const E_ABORT: u32 = 0x8000_4004;
const E_NOTIMPL: u32 = 0x8000_4001;
const E_NOINTERFACE: u32 = 0x8000_4002;
const UIA_E_ELEMENTNOTENABLED: u32 = 0x8004_0200;
const UIA_E_ELEMENTNOTAVAILABLE: u32 = 0x8004_0201;
const UIA_E_NOTSUPPORTED: u32 = 0x8004_0204;
const UIA_E_INVALIDOPERATION: u32 = 0x8013_1509;
const UIA_E_TIMEOUT: u32 = 0x8013_1505;
const RPC_E_TIMEOUT: u32 = 0x8001_011f;
const ERROR_TIMEOUT: u32 = 0x8007_05b4;
const WAIT_TIMEOUT: u32 = 0x8007_0102;

/// Snapshots kept of each process.
const KEPT_SNAPSHOTS: usize = 4;

pub fn stale_element() -> HelperError {
    HelperError::new(
        ErrorCode::StaleElement,
        "That element is not there any more. List the elements again.",
    )
}

pub fn silent_app() -> HelperError {
    HelperError::new(
        ErrorCode::CaptureFailed,
        "The app did not answer in time. It may be busy.",
    )
}

pub fn secure_field() -> HelperError {
    HelperError::new(
        ErrorCode::SecureField,
        "That is a password field, which is never read, focused or filled.",
    )
}

/// Whether a refusal with this code did nothing and may as well name the password field. The others
/// say what happened to the text.
pub fn password_explains(code: ErrorCode) -> bool {
    matches!(
        code,
        ErrorCode::PermissionDenied | ErrorCode::Unsupported | ErrorCode::StaleElement
    )
}

pub fn not_found(message: &str) -> HelperError {
    HelperError::new(ErrorCode::NotFound, message)
}

pub fn stopped() -> HelperError {
    HelperError::new(
        ErrorCode::InputFailed,
        "The operation was stopped before anything was done.",
    )
}

/// For how long after it was read a request may still change something. The app stops waiting for
/// the answer soon after that, and then does not know that anything happened.
pub fn limit(request: &Request) -> Duration {
    match request {
        Request::Input { .. }
        | Request::Hands(
            HandsRequest::Act { .. }
            | HandsRequest::SetText { .. }
            | HandsRequest::Menu { .. }
            | HandsRequest::LaunchApp { .. }
            | HandsRequest::OpenTarget { .. },
        ) => permit::LONG_LIMIT,
        _ => permit::LIMIT,
    }
}

/// The latest an answer goes out, counted from when the request was read, a little before the app
/// stops waiting: 15 s where a permit is long, 5 s for a page address, else 10 s.
pub fn answer_limit(request: &Request) -> Duration {
    match request {
        Request::Hands(HandsRequest::PageAddress { .. }) => Duration::from_millis(4_600),
        _ => limit(request) + Duration::from_millis(500),
    }
}

/// What a request that has no answer in time may still do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Late {
    /// It only asks.
    Asks,
    /// Its changes all need its permit, so that no more follow.
    Permitted,
    /// The same, but the checks before the change can move the keyboard.
    Checks,
    /// It goes on without one: a key is let go of even then.
    GoesOn,
}

pub fn when_late(request: &Request) -> Late {
    match request {
        Request::Input { event } if event.is_release() => Late::GoesOn,
        Request::Configure { .. }
        | Request::Watch { .. }
        | Request::Hands(HandsRequest::Assist { .. }) => Late::GoesOn,
        Request::Input { .. }
        | Request::ActivateApp { .. }
        | Request::ReplaceText { .. }
        | Request::Hands(
            HandsRequest::Menu { .. }
            | HandsRequest::LaunchApp { .. }
            | HandsRequest::OpenTarget { .. }
            | HandsRequest::FocusWindow { .. },
        ) => Late::Permitted,
        Request::Hands(HandsRequest::Act { .. } | HandsRequest::SetText { .. }) => Late::Checks,
        _ => Late::Asks,
    }
}

/// The answer in place of one that did not come in time.
pub fn late(kind: Late, permit: &Permit) -> HelperError {
    match kind {
        Late::Asks => silent_app(),
        Late::Permitted => gave_up(permit),
        Late::Checks => gave_up_or(permit, silent_checks),
        Late::GoesOn => {
            outcome_unknown("Windows did not answer in time. What was asked for may still be done.")
        }
    }
}

pub fn outcome_unknown(message: &str) -> HelperError {
    HelperError::new(ErrorCode::OutcomeUnknown, message)
}

pub fn not_offered() -> HelperError {
    HelperError::new(
        ErrorCode::Unsupported,
        "That element does not offer this action now.",
    )
}

/// What a call that never returned is answered with. The work may still be running in its thread,
/// but it changes nothing more.
pub fn gave_up(permit: &Permit) -> HelperError {
    gave_up_or(permit, || {
        HelperError::new(
            ErrorCode::InputFailed,
            "The app did not answer in time. Nothing was done.",
        )
    })
}

/// The same, with what to say when the action had not begun and never will.
fn gave_up_or(permit: &Permit, not_begun: impl FnOnce() -> HelperError) -> HelperError {
    if permit.withdraw() {
        outcome_unknown(
            "The app did not answer in time, and the action may have gone through. A dialog it opened can be the reason. List the window again before anything else.",
        )
    } else {
        not_begun()
    }
}

/// The checks before a press or a text give an element the keyboard, or scroll to it.
pub fn silent_checks() -> HelperError {
    HelperError::new(
        ErrorCode::CaptureFailed,
        "The app did not answer in time. Nothing was pressed or written. The keyboard may have moved.",
    )
}

/// An error from choosing a menu item once the app's window was brought forward. The ones that say
/// nothing was done are about the item: the window has moved.
pub fn only_in_front(error: HelperError) -> HelperError {
    if error.code != ErrorCode::InputFailed {
        return error;
    }
    HelperError::new(
        ErrorCode::InputFailed,
        "It was stopped or the app did not answer in time. The menu item was not chosen, but the app's window may be in front now.",
    )
}

/// What an error from an app means for the caller. `begun` says whether the call that changes
/// something had been made by then.
pub fn action_error(code: u32, begun: bool) -> HelperError {
    match (code, begun) {
        // The answers that mean the element does not do this.
        (
            0
            | E_NOTIMPL
            | E_NOINTERFACE
            | UIA_E_NOTSUPPORTED
            | UIA_E_INVALIDOPERATION
            | UIA_E_ELEMENTNOTENABLED,
            _,
        ) => not_offered(),
        (E_ABORT, false) => stopped(),
        (UIA_E_ELEMENTNOTAVAILABLE, false) => stale_element(),
        (_, false) => HelperError::new(
            ErrorCode::InputFailed,
            "The app could not be asked. Nothing was done.",
        ),
        (_, true) => outcome_unknown(
            "The app went away or gave no clear answer, and the action may have gone through. List the window again before anything else.",
        ),
    }
}

/// Why an element could not be read. Only an app that answered can say that the element is gone.
pub fn unread_element(code: u32) -> HelperError {
    match code {
        UIA_E_TIMEOUT | RPC_E_TIMEOUT | ERROR_TIMEOUT | WAIT_TIMEOUT => silent_app(),
        _ => stale_element(),
    }
}

/// Whether an error from Windows says that no answer came, rather than that nothing was started.
pub fn no_answer(code: u32) -> bool {
    let reason = code & 0xffff;
    match code >> 16 {
        // A call to another program.
        0x8001 => true,
        // The same as a Windows error, a DDE conversation that failed, and two kinds of time-out.
        0x8007 => matches!(reason, 1700..=1783 | 1156 | 1460 | 258),
        _ => false,
    }
}

/// The longest start of `text` that fits in `max` UTF-16 units without splitting a character.
pub fn cut(text: &str, max: usize) -> &str {
    let mut used = 0;
    for (at, character) in text.char_indices() {
        used += character.len_utf16();
        if used > max {
            return &text[..at];
        }
    }
    text
}

/// One element as the system gave it, before anything is left out.
#[derive(Debug, Clone, PartialEq)]
pub struct Node {
    /// Where its container is in the same list.
    pub parent: Option<usize>,
    pub role: Role,
    pub name: String,
    pub bounds: Bounds,
    pub enabled: bool,
    pub focused: bool,
    pub checked: Option<bool>,
    pub selected: Option<bool>,
    pub expanded: Option<bool>,
    pub secure: bool,
    /// Never read when `secure`.
    pub value: Option<String>,
    pub access_key: Option<String>,
    /// Of a link on a page. Read apart from the rest, as a value is.
    pub link_scheme: Option<String>,
    pub actions: Vec<Action>,
}

impl Node {
    /// What the caller is told, with a value of at most `max` units. A password field gives
    /// neither value nor actions whatever the node holds.
    fn element(&self, reference: String, parent: Option<String>, max: usize) -> Element {
        let value = self.value.as_deref().filter(|_| !self.secure);
        let shown = value.map(|value| cut(value, max));
        let cut_from = value
            .map(units)
            .filter(|&length| shown.is_some_and(|shown| units(shown) < length));
        Element {
            reference,
            role: self.role,
            name: cut(&self.name, MAX_NAME_UNITS).to_owned(),
            bounds: self.bounds,
            enabled: self.enabled,
            focused: self.focused,
            checked: self.checked,
            selected: self.selected,
            expanded: self.expanded,
            parent,
            secure: self.secure.then_some(true),
            value: shown.map(str::to_owned),
            value_length: cut_from,
            access_key: self.access_key.clone(),
            link_scheme: self.link_scheme.clone(),
            actions: if self.secure {
                Vec::new()
            } else {
                self.actions.clone()
            },
        }
    }

    /// The element read back on its own, with as much of its value as a field may hold.
    pub fn alone(&self, reference: &str) -> Element {
        self.element(reference.to_owned(), None, MAX_FIELD_UNITS)
    }

    /// Something to do or read, rather than only a place in the layout.
    fn is_useful(&self) -> bool {
        self.secure
            || self.value.as_deref().is_some_and(|value| !value.is_empty())
            || self
                .actions
                .iter()
                .any(|action| *action != Action::ScrollIntoView)
    }

    fn is_noise(&self, nodes: &[Node]) -> bool {
        if self.is_useful() {
            return false;
        }
        let bare = matches!(
            self.role,
            Role::Group | Role::Text | Role::Image | Role::Heading | Role::Other
        );
        // A button's own label comes again as a text inside it.
        let repeated = self.role == Role::Text
            && self
                .parent
                .is_some_and(|parent| nodes[parent].name == self.name);
        (bare && self.name.trim().is_empty()) || repeated
    }

    fn matches(&self, words: &[String]) -> bool {
        let has_all = |text: &str| {
            let text = text.to_lowercase();
            words.iter().all(|word| text.contains(word))
        };
        has_all(&self.name) || (!self.secure && self.value.as_deref().is_some_and(has_all))
    }

    /// The checks before anything is done to an element, in the order the contract gives.
    pub fn check(&self, expect: &Expect) -> Result<(), HelperError> {
        if self.secure {
            return Err(secure_field());
        }
        if self.role != expect.role || cut(&self.name, MAX_NAME_UNITS) != expect.name {
            return Err(stale_element());
        }
        Ok(())
    }
}

fn words(query: Option<&str>) -> Vec<String> {
    query
        .unwrap_or("")
        .split_whitespace()
        .map(str::to_lowercase)
        .collect()
}

/// `query` as the contract means it for a single name.
pub fn name_matches(name: &str, query: Option<&str>) -> bool {
    let name = name.to_lowercase();
    words(query).iter().all(|word| name.contains(word))
}

/// The elements to list, each with its place in `nodes`, and whether some were left out for
/// room. When there are too many, the useful ones win over the plain ones.
pub fn list(nodes: &[Node], query: Option<&str>, max: usize) -> (Vec<(usize, Element)>, bool) {
    let words = words(query);
    let wanted: Vec<usize> = (0..nodes.len())
        .filter(|&at| !nodes[at].is_noise(nodes) && nodes[at].matches(&words))
        .collect();
    let (useful, plain): (Vec<usize>, Vec<usize>) =
        wanted.iter().partition(|&&at| nodes[at].is_useful());
    let mut room = MAX_LISTING_UNITS;
    let mut chosen: Vec<usize> = useful
        .into_iter()
        .chain(plain)
        .take(max)
        .take_while(|&at| {
            let node = &nodes[at];
            let value = node.value.as_deref().filter(|_| !node.secure).unwrap_or("");
            let size =
                units(cut(&node.name, MAX_NAME_UNITS)) + units(cut(value, MAX_LISTED_VALUE_UNITS));
            let fits = size <= room;
            room = room.saturating_sub(size);
            fits
        })
        .collect();
    chosen.sort_unstable();
    let truncated = chosen.len() < wanted.len();
    let mut references: Vec<Option<String>> = vec![None; nodes.len()];
    let elements = chosen
        .into_iter()
        .enumerate()
        .map(|(index, at)| {
            let mut above = nodes[at].parent;
            while let Some(parent) = above
                && references[parent].is_none()
            {
                above = nodes[parent].parent;
            }
            let parent = above.and_then(|parent| references[parent].clone());
            let reference = format!("e{}", index + 1);
            references[at] = Some(reference.clone());
            (
                at,
                nodes[at].element(reference, parent, MAX_LISTED_VALUE_UNITS),
            )
        })
        .collect();
    (elements, truncated)
}

/// Ids that start with something random for this process, so none from before a restart matches.
pub struct Ids {
    prefix: String,
    made: u64,
}

impl Ids {
    pub fn new(kind: char) -> Self {
        let random = RandomState::new().build_hasher().finish();
        Ids {
            prefix: format!("{random:016x}-{kind}"),
            made: 0,
        }
    }

    pub fn next(&mut self) -> String {
        self.made += 1;
        format!("{}{}", self.prefix, self.made)
    }
}

struct Kept<T> {
    id: String,
    pid: u32,
    content: T,
}

/// The last few snapshots of each process.
pub struct Snapshots<T> {
    ids: Ids,
    kept: VecDeque<Kept<T>>,
}

impl<T> Snapshots<T> {
    pub fn new() -> Self {
        Snapshots {
            ids: Ids::new('s'),
            kept: VecDeque::new(),
        }
    }

    pub fn keep(&mut self, pid: u32, content: T) -> String {
        let id = self.ids.next();
        self.kept.push_back(Kept {
            id: id.clone(),
            pid,
            content,
        });
        if self.kept.iter().filter(|kept| kept.pid == pid).count() > KEPT_SNAPSHOTS
            && let Some(oldest) = self.kept.iter().position(|kept| kept.pid == pid)
        {
            self.kept.remove(oldest);
        }
        id
    }

    /// Nothing when the snapshot is gone or belongs to another process.
    pub fn find(&self, id: &str, pid: u32) -> Option<&T> {
        self.kept
            .iter()
            .find(|kept| kept.id == id && kept.pid == pid)
            .map(|kept| &kept.content)
    }

    /// Lets go of the snapshots of processes that have ended.
    pub fn retain(&mut self, runs: impl Fn(u32) -> bool) {
        self.kept.retain(|kept| runs(kept.pid));
    }
}

fn plain_text(text: &str) -> String {
    text.replace("\r\n", "\n")
        .replace('\r', "\n")
        .nfc()
        .collect()
}

/// Whether a field holds `expected`. A rich text field reports one line break of its own at the
/// end, which only the field may have.
pub fn holds(held: &str, expected: &str) -> bool {
    let held = plain_text(held);
    let expected = plain_text(expected);
    held == expected || held.strip_suffix('\n') == Some(expected.as_str())
}

/// What Windows itself says about a window that has the keyboard.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NativeField {
    Password,
    /// One of Windows' own text fields, and not for a password.
    Plain,
    Unknown,
}

pub fn native_field(class: &str, hides_text: bool) -> NativeField {
    let class = class.to_lowercase();
    let is_windows_own = class == "edit"
        || ["richedit", "windowsforms10.edit", "windowsforms10.richedit"]
            .iter()
            .any(|own| class.starts_with(own));
    if hides_text && class.contains("edit") {
        NativeField::Password
    } else if !hides_text && is_windows_own {
        NativeField::Plain
    } else {
        NativeField::Unknown
    }
}

/// The kinds of element that differ in what may be typed while they have the keyboard.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Document,
    /// A window, or a plain area of one.
    Area,
    TextField,
    Other,
}

/// What has the keyboard, from what the element says about itself.
pub fn focus_of(
    kind: Kind,
    password: Option<bool>,
    read_only: Option<bool>,
    native: NativeField,
) -> Focus {
    if password == Some(true) || native == NativeField::Password {
        return Focus::Password;
    }
    if native == NativeField::Plain {
        return Focus::Control;
    }
    match kind {
        Kind::Document if read_only == Some(true) => Focus::Whole,
        Kind::Document => Focus::Vague,
        Kind::Area => Focus::Whole,
        Kind::TextField if password.is_none() => Focus::Unsaid,
        Kind::TextField | Kind::Other => Focus::Control,
    }
}

/// What has the keyboard, as far as can be told.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Focus {
    Password,
    /// A control that is known not to be a password field.
    Control,
    /// Only a page or a window as a whole.
    Whole,
    /// Nothing at all, or a document that may take text.
    Vague,
    /// A text field that does not say whether it holds a password.
    Unsaid,
    /// Windows gave no answer.
    Silent,
    /// Windows could not be asked, as UI Automation did not start.
    Unasked,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Typing {
    Allowed,
    /// A password field has the keyboard.
    Secure,
    /// Only keys that move around, as `key_need` says.
    Moving,
    /// Not until something clearer has the keyboard.
    Unclear,
}

/// Whether text may be typed. A browser answers for the page as a whole before it answers for the
/// field in it that really has the keyboard, so there only a control will do for text.
pub fn typing(focus: Focus, in_browser: bool) -> Typing {
    match focus {
        Focus::Password => Typing::Secure,
        Focus::Silent | Focus::Unsaid => Typing::Unclear,
        Focus::Whole if in_browser => Typing::Moving,
        Focus::Vague | Focus::Unasked if in_browser => Typing::Unclear,
        Focus::Control | Focus::Whole | Focus::Vague | Focus::Unasked => Typing::Allowed,
    }
}

/// The same for a page without any password field in it. `again` is from a look after that was
/// found out, and `same_place` tells whether the page still had the keyboard then.
pub fn typing_in_page(again: Typing, same_place: bool) -> Typing {
    match again {
        Typing::Moving if same_place => Typing::Allowed,
        Typing::Moving => Typing::Unclear,
        clear => clear,
    }
}

/// What an input asks of whatever has the keyboard.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Need {
    /// A key that at most scrolls or moves the caret.
    Scroll,
    /// Another key that goes somewhere and can neither enter nor submit anything.
    Move,
    /// Anything that may write.
    Write,
    /// Text with a tab in it.
    WriteTab,
}

/// Only the exact combinations given here count as moving. A key that stays down is not one, nor
/// is one that leaves or reloads the page, which can lose what was typed into it.
pub fn key_need(event: &InputEvent) -> Need {
    use Modifier::{Control, Shift};
    let InputEvent::Key {
        key,
        modifiers,
        action: KeyAction::Press,
    } = event
    else {
        return Need::Write;
    };
    let with = |held: &[Modifier]| {
        held.iter().all(|one| modifiers.contains(one))
            && modifiers.iter().all(|one| held.contains(one))
    };
    match key.as_str() {
        "up" | "down" | "left" | "right" | "home" | "end" | "pageup" | "pagedown" if with(&[]) => {
            Need::Scroll
        }
        "tab" if with(&[]) || with(&[Shift]) || with(&[Control]) || with(&[Control, Shift]) => {
            Need::Move
        }
        "escape" if with(&[]) => Need::Move,
        "l" | "t" | "f" if with(&[Control]) => Need::Move,
        _ => Need::Write,
    }
}

/// Whether this is exactly one of the shortcuts that close the tab or the window in front. They
/// type nothing. With any other key held as well it is another shortcut, or none.
pub fn only_closes(event: &InputEvent) -> bool {
    let InputEvent::Key {
        key,
        modifiers,
        action: KeyAction::Press,
    } = event
    else {
        return false;
    };
    matches!(
        (key.as_str(), modifiers.as_slice()),
        ("f4", [Modifier::Alt] | [Modifier::Control]) | ("w", [Modifier::Control])
    )
}

/// Whether a closing shortcut may go out without waiting for a page to say more. Never while one of
/// Windows' own password fields has the keyboard. `look` is one immediate look and what it saw, and
/// `in_page` searches the page for a password field and looks again.
pub fn may_close_now<Seen>(
    native: Option<NativeField>,
    look: impl FnOnce() -> (Typing, Seen),
    in_page: impl FnOnce(Seen) -> Typing,
) -> bool {
    if native == Some(NativeField::Password) {
        return false;
    }
    let (first, seen) = look();
    first == Typing::Moving && in_page(seen) == Typing::Allowed
}

/// Whether the keyboard can go to another field because of this request. The app does that a little
/// after it was asked to, so what is typed next has to wait for it. Input is not counted here.
pub fn moves_keyboard(request: &Request) -> bool {
    match request {
        Request::ActivateApp { .. } | Request::ReplaceText { .. } => true,
        Request::Hands(request) => matches!(
            request,
            HandsRequest::Act { .. }
                | HandsRequest::SetText { .. }
                | HandsRequest::Menu { .. }
                | HandsRequest::LaunchApp { .. }
                | HandsRequest::OpenTarget { .. }
                | HandsRequest::FocusWindow { .. }
        ),
        _ => false,
    }
}

/// What a key can do to the keyboard and the text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Key {
    /// It stays in its field.
    Edits,
    /// It can move the keyboard, and shows nothing that could be waited for.
    Moves,
    /// It moves the keyboard, or adds this to a field that takes it.
    Types(&'static str),
    /// It presses a button, which can move the keyboard, and is a character or nothing much
    /// anywhere else.
    Space,
}

pub fn key_does(key: &str, modifiers: &[Modifier]) -> Key {
    let plain = modifiers.iter().all(|held| *held == Modifier::Shift);
    let is_character = key.chars().count() == 1;
    match key {
        "return" => Key::Types("\n"),
        "tab" if plain => Key::Types("\t"),
        "space" | " " if plain => Key::Space,
        "backspace" | "delete" | "up" | "down" | "left" | "right" | "home" | "end" | "pageup"
        | "pagedown"
            if plain =>
        {
            Key::Edits
        }
        _ if plain && is_character => Key::Edits,
        _ => Key::Moves,
    }
}

/// How long a full wait that ended in `Moving` counts for the scrolling keys after it.
const WAIT_COUNTS_FOR: Duration = Duration::from_secs(2);

/// Whether a scrolling key may go out without waiting again for a page to say more. `typing` is
/// what one immediate look gave, and `same_place` whether it found the same element in the same
/// front window as the full wait.
pub fn may_skip_wait(need: Need, typing: Typing, since_wait: Duration, same_place: bool) -> bool {
    need == Need::Scroll && typing == Typing::Moving && same_place && since_wait < WAIT_COUNTS_FOR
}

/// Whether a tab typed as text ends up in the field instead of moving the keyboard on. `lines`
/// says that it is one of Windows' own fields with several lines.
pub fn takes_tab(in_browser: bool, kind: Kind, read_only: Option<bool>, lines: bool) -> bool {
    !in_browser && (lines || (kind == Kind::Document && read_only == Some(false)))
}

/// Whether an element can be given the keyboard by name. A text field that does not say whether
/// it holds a password may well hold one.
pub fn offers_focus(focusable: bool, is_text: bool, password: Option<bool>) -> bool {
    focusable && !(is_text && password.is_none())
}

/// Whether Space presses it, as Return would.
pub fn takes_press(role: Role) -> bool {
    matches!(
        role,
        Role::Button | Role::Link | Role::Checkbox | Role::Radio | Role::MenuItem | Role::Tab
    )
}

pub fn is_text(role: Role) -> bool {
    matches!(role, Role::TextField | Role::TextArea | Role::ComboBox)
}

/// Whether a context menu may be asked for. Few apps say in advance that they have one, so it is
/// simply tried, but a text field has to be known not to hold a password: only then it lists
/// `Focus`.
pub fn offers_menu(node: &Node) -> bool {
    node.enabled && !node.secure && (!is_text(node.role) || node.actions.contains(&Action::Focus))
}

/// A field that can be read and written as a whole.
pub trait Field {
    fn read(&mut self) -> Result<String, HelperError>;
    fn write(&mut self, text: &str) -> Result<(), HelperError>;
    /// Waits a moment for the field to hold `text`.
    fn comes_to_hold(&mut self, text: &str) -> bool;
}

/// Writes `text` when the field holds `expected`, and answers only when it reads back the same.
/// Otherwise the old text is put back, and the error says when that failed too.
pub fn set_text(
    field: &mut impl Field,
    permit: &Permit,
    expected: &str,
    text: &str,
) -> Result<(), HelperError> {
    let before = field.read()?;
    if units(&before) > MAX_FIELD_UNITS || !holds(&before, expected) {
        return Err(HelperError::new(
            ErrorCode::TextChanged,
            "The field holds something else now. Nothing was written.",
        ));
    }
    if !permit.begin() {
        return Err(stopped());
    }
    let written = field.write(text);
    if let Err(error) = &written
        && matches!(
            error.code,
            ErrorCode::StaleElement | ErrorCode::CaptureFailed | ErrorCode::SecureField
        )
    {
        // Found right before writing, so nothing was written.
        return written;
    }
    let unanswered = matches!(&written, Err(error) if error.code == ErrorCode::OutcomeUnknown);
    if (written.is_ok() || unanswered) && field.comes_to_hold(text) {
        return Ok(());
    }
    if unanswered {
        // The text may still arrive, so nothing more is written.
        return written;
    }
    let untouched = field
        .read()
        .is_ok_and(|now| plain_text(&now) == plain_text(&before));
    if !untouched {
        if permit.begin() {
            let _ = field.write(&before);
        }
        if !field.comes_to_hold(&before) {
            return Err(outcome_unknown(
                "The app did not take the text as given, and the field may hold part of it.",
            ));
        }
    }
    if untouched && !permit.holds() {
        // The app had been asked to write, so "before anything was done" would not be true.
        return Err(HelperError::new(
            ErrorCode::InputFailed,
            "The operation was stopped. The field holds what it held before.",
        ));
    }
    Err(HelperError::new(
        ErrorCode::Unsupported,
        "This field does not take text that way. It holds what it held before.",
    ))
}

fn menu_name(name: &str) -> String {
    // Windows puts the shortcut after a tab: "Save\tCtrl+S".
    let name = name.split('\t').next().unwrap_or("");
    name.replace('…', "...").replace('&', "").trim().to_owned()
}

/// Which of `names` is the menu item called `wanted`: the exact name, or else the only one that
/// differs in case alone, or else in the dots at its end, which newer apps leave out.
pub fn menu_item(names: &[String], wanted: &str) -> Option<usize> {
    let wanted = menu_name(wanted);
    if let Some(at) = names.iter().position(|name| menu_name(name) == wanted) {
        return Some(at);
    }
    let lower = |name: &str| name.to_lowercase();
    let without_dots = |name: &str| name.to_lowercase().trim_end_matches('.').to_owned();
    let only_one = |same: &dyn Fn(&str) -> String| {
        let mut alike =
            (0..names.len()).filter(|at| same(&menu_name(&names[*at])) == same(&wanted));
        alike.next().filter(|_| alike.next().is_none())
    };
    only_one(&lower).or_else(|| only_one(&without_dots))
}

fn has_host(address: &str) -> bool {
    let rest = address.split_once("://").map_or("", |(_, rest)| rest);
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    !host.rsplit('@').next().unwrap_or("").is_empty()
}

pub fn is_web_address(address: &str) -> bool {
    let lower = address.to_ascii_lowercase();
    (lower.starts_with("https://") || lower.starts_with("http://"))
        && has_host(address)
        // A quote could end the address where it is handed to a program as an argument.
        && !address
            .contains(|character: char| {
                character == '"' || character.is_whitespace() || character.is_control()
            })
}

pub fn file_name(path: &str) -> &str {
    path.rsplit(['\\', '/']).next().unwrap_or(path)
}

/// The longest that a look at what has the keyboard takes.
pub const CHECK_LIMIT: Duration = Duration::from_millis(2_500);
/// How long an app gets to move the keyboard after something that can move it. Until then a page
/// still names the field that had it before, while what is typed waits behind the click or the Tab
/// and goes to the next field, which may be the password field.
pub const MOVING: Duration = Duration::from_millis(250);
/// The same in a page, whose own scripts may move the keyboard a little later. What a browser tells
/// of that trails the page: a look answered up to 410 ms after the move, and one that took 20 ms
/// still named the old field 180 ms after it.
pub const PAGE_MOVING: Duration = Duration::from_millis(550);
/// The same after a Return outside a page, where Windows tells right away.
const LONGEST_PAUSE: Duration = Duration::from_millis(50);

/// How long to wait after a Return outside a page before looking at what has the keyboard, with
/// `lines` still to type and `left` to do it in. Nothing when the wait and the look no longer fit.
pub fn line_pause(left: Duration, lines: usize) -> Option<Duration> {
    // Half of the time goes to waiting, the rest to looking.
    let pause = LONGEST_PAUSE.min(left / (2 * lines.max(1)) as u32);
    (left >= pause + CHECK_LIMIT).then_some(pause)
}

/// The file name, in lower case, of what a shortcut to `target` starts. Nothing for a document, a
/// web link, or a target that only stands for the program.
pub fn program_of(target: &str) -> Option<String> {
    let path = target.to_lowercase();
    // Windows Installer points such shortcuts at an icon and finds the program when it starts.
    if path.contains("\\windows\\installer\\") {
        return None;
    }
    let name = file_name(&path);
    let kind = name.rsplit_once('.')?.1;
    matches!(kind, "exe" | "com" | "bat" | "cmd" | "msc").then(|| name.to_owned())
}

/// The app id and the program that the list of installed apps gives for an entry. One with
/// arguments gives neither: they can make the program start something else, and the contract has
/// no way to say so.
pub fn told(
    program: &str,
    has_arguments: bool,
    owns_windows: bool,
) -> (Option<String>, Option<String>) {
    if has_arguments {
        return (None, None);
    }
    let app_id = owns_windows.then(|| program.to_owned());
    (app_id, Some(program.to_owned()))
}

fn attribute<'a>(tag: &'a str, name: &str) -> Option<&'a str> {
    tag.match_indices(name).find_map(|(at, _)| {
        if !tag[..at].ends_with(char::is_whitespace) {
            return None;
        }
        let rest = tag[at + name.len()..].trim_start().strip_prefix('=')?;
        let rest = rest.trim_start();
        let quote = rest.chars().next().filter(|c| matches!(c, '"' | '\''))?;
        rest[1..].split(quote).next()
    })
}

/// What a packaged app runs, from its package's manifest.
#[derive(Debug, PartialEq, Eq)]
pub struct PackagedProgram {
    pub program: String,
    /// It opens its own windows. Others appear inside a window of Windows' own.
    pub owns_windows: bool,
}

pub fn packaged_program(manifest: &str, application: &str) -> Option<PackagedProgram> {
    let tag = manifest.split("<Application").skip(1).find_map(|rest| {
        let tag = rest.split('>').next()?;
        (tag.starts_with(char::is_whitespace) && attribute(tag, "Id") == Some(application))
            .then_some(tag)
    })?;
    let program = file_name(attribute(tag, "Executable")?).to_lowercase();
    let full_trust = attribute(tag, "EntryPoint")
        .is_some_and(|entry| entry.eq_ignore_ascii_case("Windows.FullTrustApplication"))
        || attribute(tag, "uap10:TrustLevel") == Some("mediumIL")
        || attribute(tag, "uap10:RuntimeBehavior") == Some("packagedClassicApp");
    (!program.is_empty()).then_some(PackagedProgram {
        program,
        owns_windows: full_trust,
    })
}

/// `\\.\DISPLAY2` is `d2`.
pub fn display_id(device: &str) -> String {
    let number: String = device.chars().filter(char::is_ascii_digit).collect();
    if number.is_empty() {
        device.trim().to_owned()
    } else {
        format!("d{number}")
    }
}

/// What `ask` answers in the end. When the app did not answer in time it is asked again while `more`
/// says so, because the machine may have stood still for a moment. Only for asking what changes
/// nothing.
pub fn patiently<T>(
    mut ask: impl FnMut() -> Result<T, HelperError>,
    mut more: impl FnMut() -> bool,
) -> Result<T, HelperError> {
    loop {
        match ask() {
            Err(error) if error.code == ErrorCode::CaptureFailed && more() => {}
            answer => return answer,
        }
    }
}

/// A window on its way to the front.
pub trait Window {
    fn is_in_front(&self) -> bool;
    fn is_minimised(&self) -> bool;
    /// Whether it may still be moved: there is time left, nobody said stop, and it is the same one.
    fn may_rise(&self) -> bool;
    /// Asks for it to come to the front, and gives it a moment to do so.
    fn ask(&self);
}

/// Has a window come to the front, and answers whether it had to. Windows can let that come to
/// nothing, so it is asked again for as long as it may be.
/// Nothing when it did not come. A minimised one is never brought back: that gives it another size,
/// and what was checked in it no longer holds.
pub fn bring_forward(window: &impl Window) -> Option<bool> {
    let mut had_to = false;
    loop {
        if window.is_minimised() {
            return None;
        }
        if window.is_in_front() {
            return Some(had_to);
        }
        if !window.may_rise() {
            return None;
        }
        had_to = true;
        window.ask();
    }
}

/// The last of several looks, all of which have to succeed. `more` waits a little and says whether
/// to look again; the last look starts after it said no.
pub fn stays<T, E>(
    mut look: impl FnMut() -> Result<T, E>,
    mut more: impl FnMut() -> bool,
) -> Result<T, E> {
    while more() {
        look()?;
    }
    look()
}

#[cfg(test)]
#[path = "decide_tests.rs"]
mod tests;
