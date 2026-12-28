//! What could last have given the keyboard to another field, and whether the page has handled it.
//!
//! A page takes its input in order. Text sent after a click or a Tab goes where that puts the
//! keyboard, but until the page has handled it, UI Automation still names the field from before.

use std::thread;
use std::time::{Duration, Instant};

use ::windows::Win32::Foundation::POINT;
use ::windows::Win32::UI::Accessibility::UIA_IsPasswordPropertyId;

use super::focus;
use super::uia::{self, Automation, Live};
use crate::bounded;
use crate::decide::{
    self, CHECK_LIMIT, Key, Kind, MOVING, NativeField, PAGE_MOVING, Typing, stopped,
};
use crate::permit::Permit;
use crate::proof::{self, After, Arrival, Before, Chosen, Last, Lateness, Line, TEXT_LIMIT};
use crate::protocol::{ErrorCode, HelperError};

/// How long a page gets to show where the keyboard is before a key that only moves the keyboard on.
const KEY_LIMIT: Duration = Duration::from_millis(1_000);
const POLL: Duration = Duration::from_millis(15);

/// The last of what was sent, as far as it is not known to be handled.
#[derive(Clone)]
pub struct Moved {
    at: Instant,
    /// Whether it can move the keyboard, also outside a page.
    moves: bool,
    place: Place,
    /// The last key or text, also when a click came after it.
    sent: Sent,
}

/// Where the keyboard was told to go after the last key or text.
#[derive(Clone, Copy)]
enum Place {
    Nowhere,
    /// Where the mouse was clicked.
    At(i32, i32),
    /// To something that was asked for by name.
    Named,
}

#[derive(Clone)]
enum Sent {
    /// Nothing whose effect could be waited for.
    Nothing,
    /// Text. It stays in its field.
    Text(Mark),
    /// A key that can move the keyboard.
    Key(Mark),
    /// Such a key, sent while the app did not say what has the keyboard.
    Lost,
}

/// What had the keyboard before something was typed, and the text in it.
#[derive(Clone)]
pub struct Mark {
    element: Option<Live>,
    /// Whether that is a field for text, or may be one.
    in_field: bool,
    /// Whether Space presses it.
    on_button: bool,
    /// Nothing when it has no text or the text cannot be read.
    before: Option<Before>,
    typed: String,
}

/// Before something that types: waits until the page has shown where the keyboard is, and then as
/// long as its scripts may take to move it on. `page` is given when a page has the keyboard.
pub fn settle(
    moved: Option<&Moved>,
    page: Option<&Automation>,
    permit: &Permit,
) -> Result<(), HelperError> {
    let Some(moved) = moved else { return Ok(()) };
    let rest = |time| permit.rest(time).then_some(()).ok_or_else(stopped);
    let usual = |time: Duration| rest(time.saturating_sub(moved.at.elapsed()));
    let Some(page) = page else {
        return if moved.moves { usual(MOVING) } else { Ok(()) };
    };
    let begun = Instant::now();
    let mut spent = Duration::ZERO;
    while spent < TEXT_LIMIT {
        match moved.arrival(page, spent, TEXT_LIMIT, permit) {
            Some(((Arrival::Proven, there), late)) => {
                rest(proof::pause(late))?;
                // With several keys on their way, the first one may have moved it there.
                if there.is_none_or(|there| stays(page, there)) {
                    return Ok(());
                }
            }
            Some(((Arrival::Untold, _), _)) => return usual(PAGE_MOVING),
            Some(((Arrival::Unshown, _), _)) => return rest(PAGE_MOVING),
            None => break,
        }
        spent = begun.elapsed();
    }
    if !permit.holds() {
        return Err(stopped());
    }
    Err(HelperError::new(
        ErrorCode::InputFailed,
        "The page did not show which field has the keyboard, so nothing was typed. Click the field first.",
    ))
}

/// Whether `there` still has the keyboard.
fn stays(page: &Automation, there: Live) -> bool {
    let page = page.clone();
    bounded::within(CHECK_LIMIT, move || {
        page.is_same(there.get(), &page.focused().ok()?)
    })
    .flatten()
        == Some(true)
}

impl Moved {
    fn new(moves: bool, sent: Sent) -> Self {
        Moved {
            at: Instant::now(),
            moves,
            place: Place::Nowhere,
            sent,
        }
    }

    /// After something that waits for its own effect, such as pressing a button by name.
    pub fn by_request(earlier: Option<Moved>) -> Self {
        Moved {
            place: Place::Named,
            ..Moved::new(true, earlier.map_or(Sent::Nothing, |earlier| earlier.sent))
        }
    }

    pub fn by_click(earlier: Option<Moved>, x: i32, y: i32) -> Self {
        Moved {
            place: Place::At(x, y),
            ..Moved::by_request(earlier)
        }
    }

    /// After letting go of a key or button.
    pub fn by_release(earlier: Option<Moved>) -> Self {
        let mut moved = earlier.unwrap_or_else(|| Moved::new(true, Sent::Nothing));
        moved.at = Instant::now();
        moved.moves = true;
        moved
    }

    /// After text, of which `mark` has the last piece. There is none outside a page.
    pub fn by_text(mark: Option<Mark>, moves: bool, in_page: bool) -> Self {
        let sent = match mark {
            Some(mark) if moves => Sent::Key(mark),
            Some(mark) => Sent::Text(mark),
            None if moves && in_page => Sent::Lost,
            None => Sent::Nothing,
        };
        Moved::new(moves, sent)
    }

    /// Before `key` goes out: what will be known after it. Waits for what was sent before, which
    /// could otherwise be taken for what this key does.
    pub fn by_key(
        earlier: Option<&Moved>,
        key: Key,
        page: Option<&Automation>,
        permit: &Permit,
    ) -> Self {
        let moves = key != Key::Edits;
        let Some(page) = page else {
            return Moved::new(moves, Sent::Nothing);
        };
        let unknown = earlier.filter(|earlier| {
            earlier
                .arrival(page, Duration::ZERO, KEY_LIMIT, permit)
                .is_none()
        });
        let typed = match (key, unknown) {
            (Key::Types(typed), _) => typed,
            // It stays where it is, and so does the question where that is.
            (Key::Edits, Some(earlier)) => return earlier.clone(),
            // Another element with the keyboard after it answers for the earlier one as well.
            (Key::Moves, Some(_)) => "",
            (Key::Space, _) => " ",
            (Key::Edits | Key::Moves, None) => return Moved::new(moves, Sent::Nothing),
        };
        let mark = Mark::take(page, typed.to_owned(), KEY_LIMIT, CHECK_LIMIT + KEY_LIMIT);
        if key == Key::Space && mark.as_ref().is_some_and(|mark| !mark.on_button) {
            // Only a character here, or it scrolls.
            return unknown.map_or_else(|| Moved::new(false, Sent::Nothing), Moved::clone);
        }
        Moved::new(moves, mark.map_or(Sent::Lost, Sent::Key))
    }

    /// Nothing when the page has not shown within `limit`, of which `spent` is over, where the
    /// keyboard is. After a key also the element that has it.
    fn arrival(
        &self,
        page: &Automation,
        spent: Duration,
        limit: Duration,
        permit: &Permit,
    ) -> Option<((Arrival, Option<Live>), Duration)> {
        if matches!(
            (self.place, &self.sent),
            (Place::Nowhere | Place::Named, Sent::Nothing)
        ) {
            return Some(((Arrival::Untold, None), Duration::ZERO));
        }
        let (automation, watched, moved) = (page.clone(), permit.clone(), self.clone());
        let in_browser = focus::in_browser();
        let left = limit.saturating_sub(spent);
        bounded::within(left + CHECK_LIMIT, move || {
            until(left, &watched, |waited| {
                moved.look(&automation, in_browser, spent + waited)
            })
        })
        .flatten()
    }

    fn look(
        &self,
        page: &Automation,
        in_browser: bool,
        waited: Duration,
    ) -> Option<(Arrival, Option<Live>)> {
        let now = page.focused();
        let chosen = match self.place {
            Place::Nowhere => Chosen::Nothing,
            Place::Named => Chosen::Other,
            Place::At(x, y) => match page.field_at(POINT { x, y })? {
                Some(field) => Chosen::Field {
                    has_keyboard: now.as_ref().is_ok_and(|now| page.is_within(now, &field)),
                },
                None => Chosen::Other,
            },
        };
        let last = match &self.sent {
            Sent::Nothing => Last::Nothing,
            Sent::Lost => Last::Lost,
            Sent::Text(mark) => Last::Text(mark.now(page).map(|(after, _)| after)),
            Sent::Key(mark) => Last::Key {
                after: mark.now(page).map(|(after, _)| after),
                in_field: mark.in_field,
            },
        };
        let there = now.ok().filter(|_| matches!(last, Last::Key { .. }));
        let is_field = matches!(chosen, Chosen::Field { .. });
        proof::arrival(chosen, last, in_browser, waited)
            .map(|arrival| (arrival, there.filter(|_| !is_field).map(Live::new)))
    }
}

impl Mark {
    /// The field as it is now, before `typed` goes to it. Nothing when the app does not say what
    /// has the keyboard. A text that takes longer than `limit` to read counts as unreadable. All of
    /// it ends after `left`.
    pub fn take(
        automation: &Automation,
        typed: String,
        limit: Duration,
        left: Duration,
    ) -> Option<Mark> {
        let begun = Instant::now();
        let asked = automation.clone();
        let (element, in_field, on_button) =
            bounded::within(CHECK_LIMIT.min(left), move || match asked.focused() {
                Ok(element) => {
                    let (in_field, on_button) =
                        (uia::may_take_text(&element), uia::takes_press(&element));
                    Some((Some(Live::new(element)), in_field, on_button))
                }
                // Success with nothing in it: no element has the keyboard.
                Err(error) if error.code().is_ok() => Some((None, false, false)),
                Err(_) => None,
            })
            .flatten()?;
        let (asked, field) = (automation.clone(), element.clone());
        let limit = limit.min(left.saturating_sub(begun.elapsed()));
        let before = bounded::within(limit, move || {
            let field = field?;
            let text = asked.value(field.get())?;
            let selected = asked.selected(field.get()).unwrap_or_default();
            Some(Before::new(&text, &selected))
        })
        .flatten();
        Some(Mark {
            element,
            in_field,
            on_button,
            before,
            typed,
        })
    }

    /// Whether text may go to it. A text field has to say that it holds no password.
    pub fn typing(&self) -> Typing {
        let Some(element) = self.element.as_ref().map(Live::get) else {
            return Typing::Allowed;
        };
        let kind = if uia::is_text_field(element) {
            Kind::TextField
        } else {
            Kind::Other
        };
        let password = uia::flag(element, UIA_IsPasswordPropertyId);
        decide::typing(
            decide::focus_of(kind, password, None, NativeField::Unknown),
            true,
        )
    }

    /// Whether the field will show what is typed into it.
    pub fn is_shown(&self) -> bool {
        self.before.is_some()
    }

    /// Whether this is the field of `earlier`, and still as it was when it answered for what was
    /// typed there. Not when that is still open after `left`.
    pub fn follows(
        &mut self,
        automation: &Automation,
        earlier: &Mark,
        seen: &Seen,
        left: Duration,
    ) -> bool {
        let (Some(now), Some(was)) = (self.element.clone(), earlier.element.clone()) else {
            return false;
        };
        let is_as_seen = match (&seen.text, &mut self.before, &earlier.before) {
            (Some(text), Some(now), Some(before)) => before.became(&earlier.typed, text, now),
            // It could not be read.
            (None, ..) => true,
            _ => false,
        };
        let automation = automation.clone();
        is_as_seen
            && bounded::within(CHECK_LIMIT.min(left), move || {
                automation.is_same(was.get(), now.get())
            })
            .flatten()
                == Some(true)
    }

    /// Waits until it is known what became of the line that was typed. Nothing when the page does
    /// not show that within `limit`, or does not answer within `left`. It also tells how late the
    /// page was.
    pub fn wait(
        &self,
        automation: &Automation,
        limit: Duration,
        left: Duration,
        permit: &Permit,
    ) -> Option<(Seen, Duration)> {
        let (automation, permit, mark) = (automation.clone(), permit.clone(), self.clone());
        let in_browser = focus::in_browser();
        bounded::within((limit + CHECK_LIMIT).min(left), move || {
            until(limit, &permit, |waited| {
                let (after, text) = mark.now(&automation)?;
                let line = proof::line(after, in_browser, waited)?;
                Some(Seen { line, text })
            })
        })
        .flatten()
    }

    /// What the field shows, and its text if that can be read. Nothing when the app does not say.
    fn now(&self, automation: &Automation) -> Option<(After, Option<String>)> {
        let now = automation.focused().ok()?;
        let Some(element) = &self.element else {
            return Some((After::Elsewhere, None));
        };
        if !automation.is_same(element.get(), &now)? {
            return Some((After::Elsewhere, None));
        }
        let Some(before) = &self.before else {
            return Some((After::Unread, None));
        };
        let text = automation.value(&now)?;
        let shown = before.shows(&self.typed, &text, || automation.behind_caret(&now));
        Some((After::Same(shown), Some(text)))
    }
}

/// What became of a line, and the text of the field at that time if it can be read.
pub struct Seen {
    pub line: Line,
    text: Option<String>,
}

/// Looks again and again until there is an answer, the time is up or the work is stopped. Each look
/// is told how long it has been, and the answer comes with how late the page was.
fn until<T>(
    limit: Duration,
    permit: &Permit,
    mut look: impl FnMut(Duration) -> Option<T>,
) -> Option<(T, Duration)> {
    let begun = Instant::now();
    let mut lateness = Lateness::default();
    loop {
        let waited = begun.elapsed();
        lateness.look(waited);
        if let Some(seen) = look(waited) {
            lateness.look(begun.elapsed());
            return Some((seen, lateness.late));
        }
        if waited >= limit || !permit.holds() {
            return None;
        }
        thread::sleep(POLL);
    }
}
