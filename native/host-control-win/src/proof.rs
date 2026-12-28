//! Whether a page has handled what was typed into it, told from the text of the field.
//!
//! What is typed waits in line behind the page's own work. Until the page has handled a Return,
//! what is known of the keyboard is from before it, however long ago the Return was sent.

use std::time::Duration;

use crate::decide::PAGE_MOVING;

/// How long a page gets to show that it handled a Return.
const LIMIT: Duration = Duration::from_millis(3_000);
/// What a line usually takes until it is shown and looked at.
const USUAL: Duration = Duration::from_millis(150);
/// What the looks between the pause and the next line take on a busy computer. With the pause and
/// `USUAL` that makes 1 s for a line. Whole texts took 0.6 s for each line on a quiet test desktop,
/// and up to 0.93 s on a busy one.
const LOOKS: Duration = Duration::from_millis(300);
/// How long those looks may take when the time runs out.
const LAST_LOOKS: Duration = Duration::from_millis(1_000);
/// What the longest text leaves of the time, for a computer that is slower still.
const SPARE: Duration = Duration::from_millis(2_000);
/// The most that the time between two looks says about the page. A longer one means that the whole
/// machine stood still.
const LONGEST_GAP: Duration = Duration::from_millis(500);
/// The most that a slow page adds to the pause. It has just shown the line, so it is running again
/// and does at once what was due in the meantime.
const LONGEST_EXTRA: Duration = Duration::from_millis(1_000);

/// The text of a field before something is typed into it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Before {
    text: String,
    /// The part that is selected, which the first character replaces.
    selected: String,
    /// Whether the line break at the end is only the browser's own, which keeps an empty last line
    /// open and goes when something is typed there.
    spare: bool,
}

/// What a field shows of something typed into it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Shown {
    /// Nothing or only the start of it: the page is not done.
    Part,
    /// All of it, the line break included, and no other change than the indent or list mark that
    /// many editors put at the start of the new line.
    All,
    /// Another change: the page cleared, sent or rewrote the text.
    Otherwise,
}

impl Before {
    pub fn new(text: &str, selected: &str) -> Self {
        Before {
            text: tidy(text),
            selected: tidy(selected),
            spare: false,
        }
    }

    /// What the field shows of `typed`, now that it holds `after`. `behind` reads the text behind
    /// the caret, or gives nothing while that is not known.
    pub fn shows(
        &self,
        typed: &str,
        after: &str,
        behind: impl FnOnce() -> Option<String>,
    ) -> Shown {
        let after = tidy(after);
        // A key that types nothing is never shown by the text.
        if after == self.text || typed.is_empty() {
            return Shown::Part;
        }
        if let Some(plain) = self
            .texts()
            .find_map(|text| plainly(text, &self.selected, typed, &after))
        {
            return plain;
        }
        let begun: Vec<_> = self.begun_lines(typed, &after).collect();
        if begun.is_empty() {
            return Shown::Otherwise;
        }
        // Until the caret is behind what the page added, the page is not done.
        match behind().map(|behind| tidy(&behind)) {
            Some(behind) if begun.iter().any(|line| line.ends_before(&behind)) => Shown::All,
            _ => Shown::Part,
        }
    }

    /// Whether the field that showed all of `typed` when it held `seen` still holds exactly that
    /// `now`.
    pub fn became(&self, typed: &str, seen: &str, now: &mut Before) -> bool {
        now.spare = self.begun_lines(typed, &now.text).any(|line| line.spare);
        now.text == tidy(seen)
    }

    /// The text that what is typed next is added to.
    fn texts(&self) -> impl Iterator<Item = &str> {
        let without = self.text.strip_suffix('\n').filter(|_| self.spare);
        [Some(self.text.as_str()), without].into_iter().flatten()
    }

    /// Every way in which `after` can be the text with `typed` and the start of a new line added.
    fn begun_lines<'a>(
        &'a self,
        typed: &'a str,
        after: &'a str,
    ) -> impl Iterator<Item = Begun<'a>> {
        self.texts()
            .filter(|_| typed.ends_with('\n'))
            .flat_map(move |text| {
                places(text, &self.selected, after).filter_map(move |at| {
                    let behind = text.get(at + self.selected.len()..)?;
                    let line = after.get(at..)?.strip_prefix(typed)?;
                    let start = line.strip_suffix(behind)?;
                    let (start, spare) = match start.strip_suffix('\n') {
                        Some(start) if behind.is_empty() => (start, true),
                        _ => (start, false),
                    };
                    is_line_start(start).then_some(Begun { behind, spare })
                })
            })
    }
}

/// A new line that the page has put something at the start of.
struct Begun<'a> {
    /// The text after it, from before anything was typed.
    behind: &'a str,
    /// Whether the browser's own line break is there as well.
    spare: bool,
}

impl Begun<'_> {
    /// Whether the caret is at the end of the line when `behind` is what follows the caret.
    fn ends_before(&self, behind: &str) -> bool {
        behind == self.behind || (self.spare && behind == "\n")
    }
}

/// What `after` shows of `typed` if nothing else was added. Nothing for any other change.
fn plainly(text: &str, selected: &str, typed: &str, after: &str) -> Option<Shown> {
    let arrived = after
        .len()
        .checked_sub(text.len().saturating_sub(selected.len()))?;
    let start = typed.as_bytes().get(..arrived)?;
    places(text, selected, after)
        .any(|at| after.as_bytes()[at..].starts_with(start))
        .then_some(if arrived == typed.len() {
            Shown::All
        } else {
            Shown::Part
        })
}

/// Where in `text` something could have been put instead of `selected` to make it `after`.
fn places(text: &str, selected: &str, after: &str) -> impl Iterator<Item = usize> {
    let alike = |(one, other): &(u8, u8)| one == other;
    let first = text.bytes().zip(after.bytes()).take_while(alike).count();
    let last = text
        .bytes()
        .rev()
        .zip(after.bytes().rev())
        .take_while(alike)
        .count();
    let kept = text.len().saturating_sub(selected.len());
    (kept.saturating_sub(last)..=first.min(kept))
        .filter(move |at| text.as_bytes()[*at..].starts_with(selected.as_bytes()))
}

/// Whether this is what editors put at the start of a new line: an indent and at most one list
/// mark.
fn is_line_start(start: &str) -> bool {
    let is_space = |one: char| one == ' ' || one == '\t';
    let mark = start.trim_matches(is_space);
    let number = mark.strip_suffix(['.', ')']).unwrap_or_default();
    start.chars().count() <= LONGEST_START
        && (matches!(mark, "" | "-" | "*" | "•" | "◦" | "▪" | "‣")
            || (!number.is_empty() && number.bytes().all(|one| one.is_ascii_digit())))
}

/// The most characters that count as the start of a new line.
const LONGEST_START: usize = 40;

/// How long a page gets to show what a key did where that may never be shown.
const SOON: Duration = Duration::from_millis(1_000);

/// How long a page gets to show where a click or a key put the keyboard, before text goes to it.
pub const TEXT_LIMIT: Duration = Duration::from_millis(3_000);

/// What was chosen to have the keyboard since the last key or text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Chosen {
    Nothing,
    /// A field that was clicked, and whether it has the keyboard by now.
    Field {
        has_keyboard: bool,
    },
    /// Something else: a click where no field is, or a request by name.
    Other,
}

/// What the element that had the keyboard before a key or text shows now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum After {
    Same(Shown),
    /// It still has the keyboard, and its text cannot be read or it has none.
    Unread,
    /// Another element has the keyboard.
    Elsewhere,
}

/// The last key or text, and what is seen of it. No `After` when the app does not say.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Last {
    Nothing,
    /// It stays in its field.
    Text(Option<After>),
    /// It can move the keyboard. `in_field` tells whether it went to a field for text.
    Key {
        after: Option<After>,
        in_field: bool,
    },
    /// A key, sent while the app did not say what has the keyboard.
    Lost,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Arrival {
    /// The page has shown where the keyboard is.
    Proven,
    /// There is nothing that would be shown.
    Untold,
    /// The page has not shown it in all its time, and something else was chosen since.
    Unshown,
}

/// Whether the page is known to be done with the last input, `waited` after the first look.
/// Nothing while it is not. What has the keyboard then is still checked for a password.
/// `in_browser` is false for a page inside another app: the keyboard stays more often in one field
/// there, and few of those let their text be read.
pub fn arrival(chosen: Chosen, last: Last, in_browser: bool, waited: Duration) -> Option<Arrival> {
    if let Chosen::Field { has_keyboard } = chosen {
        return has_keyboard.then_some(Arrival::Proven);
    }
    // An app that never shows a field, or a key on something without text, must not block for good.
    let soon = (waited >= SOON).then_some(Arrival::Untold);
    // A click where no field is does not undo what an earlier key is still about to do, such as
    // moving the keyboard to a password field.
    let at_last = (chosen == Chosen::Other && waited >= TEXT_LIMIT).then_some(Arrival::Unshown);
    match last {
        Last::Nothing => Some(Arrival::Untold),
        Last::Text(None | Some(After::Same(Shown::Part))) => soon,
        Last::Text(_) => Some(Arrival::Untold),
        Last::Key {
            after: Some(After::Elsewhere | After::Same(Shown::All)),
            ..
        } => Some(Arrival::Proven),
        Last::Key {
            after: Some(After::Unread),
            ..
        } if !in_browser => soon,
        // The page's own change to the text says nothing about the key.
        Last::Key { in_field: true, .. } | Last::Lost => at_last,
        Last::Key { .. } => soon,
    }
}

/// What became of a line that was typed into a page.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Line {
    /// The field shows it.
    Shown,
    /// The field cannot be read, and has had its time.
    Unseen,
    /// The page did something else with it.
    Lost,
}

/// Nothing while it is not known, `waited` after the first look.
pub fn line(after: After, in_browser: bool, waited: Duration) -> Option<Line> {
    match after {
        After::Same(Shown::All) => Some(Line::Shown),
        After::Same(Shown::Otherwise) | After::Elsewhere => Some(Line::Lost),
        After::Unread if !in_browser && waited >= SOON => Some(Line::Unseen),
        After::Same(Shown::Part) | After::Unread => None,
    }
}

/// Browsers and fields differ in how they give a line break and a space.
fn tidy(text: &str) -> String {
    text.replace("\r\n", "\n")
        .replace('\r', "\n")
        .replace('\u{a0}', " ")
}

/// How long to wait for a line to show, with `left` to type in. Nothing when what follows it no
/// longer fits.
pub fn wait(left: Duration) -> Option<Duration> {
    wait_begins(left).map(|left| left.min(LIMIT))
}

/// Until when such a wait can begin or go on.
fn wait_begins(left: Duration) -> Option<Duration> {
    left.checked_sub(PAGE_MOVING + LAST_LOOKS)
}

/// How late a page was, without the time in which the whole machine stood still.
#[derive(Default)]
pub struct Lateness {
    seen: Duration,
    pub late: Duration,
}

impl Lateness {
    /// Another look, this long after the first one.
    pub fn look(&mut self, at: Duration) {
        self.late += at.saturating_sub(self.seen).min(LONGEST_GAP);
        self.seen = at;
    }
}

/// How long the page then gets to move the keyboard. One that was slow to show the line may be slow
/// to do that as well.
pub fn pause(late: Duration) -> Duration {
    PAGE_MOVING + late.saturating_sub(USUAL).min(LONGEST_EXTRA)
}

/// How many lines can be typed into a page in the time that is left, on a busy computer.
/// `is_shown` is false for a field that will not show them.
fn most_lines(is_shown: bool, left: Duration) -> usize {
    let shown = if is_shown { USUAL + PAGE_MOVING } else { SOON };
    // The first line needs no wait. The last wait has to begin while `wait` still allows it.
    wait_begins(left).map_or(1, |last| {
        2 + (last.as_millis() / (shown + LOOKS).as_millis()) as usize
    })
}

/// Why a text of this many lines is not begun in a page, with `left` of the `whole` time. `unit` is
/// what was counted.
pub fn no_room(
    lines: usize,
    unit: &str,
    is_shown: bool,
    left: Duration,
    whole: Duration,
) -> Option<String> {
    let most = most_lines(is_shown, whole.saturating_sub(SPARE));
    let now = most_lines(is_shown, left);
    if lines > most {
        Some(format!(
            "Too many {unit} for a page at once: at most {most} fit. Nothing was typed. Type fewer at a time, or set the text of the field instead."
        ))
    } else if lines > now {
        Some(format!(
            "The app was slow to answer, so only {now} of {lines} {unit} would still fit. Nothing was typed. Try again."
        ))
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shows(before: &str, typed: &str, after: &str) -> Shown {
        Before::new(before, "").shows(typed, after, || None)
    }

    /// The same with the caret where `after` has a `|`.
    fn shows_at(before: &str, typed: &str, after: &str) -> Shown {
        let (front, behind) = after.split_once('|').unwrap();
        let behind = Some(behind.to_owned());
        Before::new(before, "").shows(typed, &after.replace('|', ""), || {
            assert!(!front.is_empty());
            behind
        })
    }

    #[test]
    fn a_line_counts_only_once_all_of_it_is_there() {
        assert_eq!(shows("a\n", "xy\n", "a\n"), Shown::Part);
        assert_eq!(shows("a\n", "xy\n", "a\nx"), Shown::Part);
        assert_eq!(shows("a\n", "xy\n", "a\nxy"), Shown::Part);
        assert_eq!(shows("a\n", "xy\n", "a\nxy\n"), Shown::All);
        assert_eq!(shows("", "\n", "\r\n"), Shown::All);
        assert_eq!(shows("a", "b \n", "ab\u{a0}\r\n"), Shown::All);
    }

    #[test]
    fn a_line_can_arrive_anywhere_in_the_text() {
        assert_eq!(shows("ad", "b\n", "ab\nd"), Shown::All);
        assert_eq!(shows("ad", "b\n", "b\nad"), Shown::All);
        // The same characters around it leave several places it could be in.
        assert_eq!(shows("x\nx\n", "x\n", "x\nx\nx\n"), Shown::All);
        assert_eq!(shows("ab", "ab", "aabb"), Shown::All);
        assert_eq!(shows("é", "è\n", "éè\n"), Shown::All);
    }

    #[test]
    fn a_line_break_that_was_not_typed_is_no_proof() {
        // An earlier one, the page's own, and one more than was typed.
        assert_eq!(shows("a\nb", "x\n", "a\nbx"), Shown::Part);
        assert_eq!(shows("ab", "x\n", "a\nbx"), Shown::Otherwise);
        assert_eq!(shows("ab", "x\n", "ab\n"), Shown::Otherwise);
        assert_eq!(shows("ab", "x\n", "abx\n\n\n"), Shown::Otherwise);
    }

    #[test]
    fn the_start_that_a_page_gives_a_new_line_is_no_other_change() {
        for start in [
            "    ", "\t\t", "- ", "* ", "• ", "  - ", "2. ", "12) ", "\u{a0}\t",
        ] {
            let after = format!("- ax\n{start}|");
            assert_eq!(shows_at("- a", "x\n", &after), Shown::All, "{start}");
            let after = format!("- ax\n{start}|\nb");
            assert_eq!(shows_at("- a\nb", "x\n", &after), Shown::All, "{start}");
            // The browser keeps the last line open with a break of its own.
            for after in [format!("- ax\n{start}|\n"), format!("- ax\n{start}\n|")] {
                assert_eq!(shows_at("- a", "x\n", &after), Shown::All, "{start}");
            }
        }
        assert_eq!(shows_at("ab", "x\n", "abx\n|\n"), Shown::All);
    }

    #[test]
    fn a_new_line_that_is_not_done_or_holds_something_else_is_no_proof() {
        // The caret is not known, or not at the end of the new line.
        assert_eq!(shows("- a", "x\n", "- ax\n- "), Shown::Part);
        assert_eq!(shows_at("- a", "x\n", "- ax|\n- "), Shown::Part);
        assert_eq!(shows_at("- a\nb", "x\n", "- ax\n- \nb|"), Shown::Part);
        // Only the end of the text has a break of the browser's own.
        assert_eq!(shows_at("a\nb", "x\n", "ax\n\n|\nb"), Shown::Otherwise);
        let long = format!("ax\n{}|", " ".repeat(LONGEST_START + 1));
        for after in [
            "ax\n- - |",
            "ax\n-x|",
            "ax\n1|",
            "ax\n.|",
            "ax\n> |",
            "ax\nb|",
            "ax\n- \n\n|",
            // Something else changed as well.
            "Ax\n- |",
            "x\n- |",
            "- |",
            &long,
        ] {
            assert_eq!(shows_at("a", "x\n", after), Shown::Otherwise, "{after}");
        }
        // Without a line break there is no new line.
        assert_eq!(shows_at("a", "x", "ax  |"), Shown::Otherwise);
    }

    #[test]
    fn the_second_look_wants_exactly_the_text_of_the_first() {
        let was = Before::new("- a", "");
        let became = |seen, now| was.became("x\n", seen, &mut Before::new(now, ""));
        assert!(became("- ax\n", "- ax\r\n"));
        assert!(became("- ax\n- ", "- ax\n- "));
        assert!(!became("- ax\n", "- ax\n- "));
        assert!(!became("- ax\n- ", "- ax\n"));
        assert!(!became("- ax\n- ", ""));
    }

    #[test]
    fn the_break_of_the_browser_goes_when_the_next_line_is_typed() {
        let mut now = Before::new("ax\n- \n", "");
        assert!(Before::new("a", "").became("x\n", "ax\n- \n", &mut now));
        let shows = |after, behind: &str| now.shows("y\n", after, || Some(behind.to_owned()));
        assert_eq!(shows("ax\n- y", ""), Shown::Part);
        // Such a field always shows one more break after a Return, so this one is not the typed one.
        assert_eq!(shows("ax\n- y\n", "\n"), Shown::Part);
        assert_eq!(shows("ax\n- y\n\n", ""), Shown::All);
        assert_eq!(shows("ax\n- y\n- \n", "\n"), Shown::All);
        assert_eq!(shows("ax\n- ", ""), Shown::Part);
        // A line break that was in the text must stay.
        let kept = Before::new("ax\n- \n", "");
        assert_eq!(kept.shows("y\n", "ax\n- y", || None), Shown::Otherwise);
    }

    #[test]
    fn a_line_that_cannot_be_read_counts_only_in_an_app_that_is_no_browser() {
        let (app, browser) = (false, true);
        assert_eq!(line(After::Unread, app, SOON), Some(Line::Unseen));
        assert_eq!(line(After::Unread, app, SOON - USUAL), None);
        assert_eq!(line(After::Unread, browser, LIMIT), None);
        for in_browser in [app, browser] {
            let line = |after| line(after, in_browser, SOON);
            assert_eq!(line(After::Same(Shown::All)), Some(Line::Shown));
            assert_eq!(line(After::Same(Shown::Part)), None);
            assert_eq!(line(After::Same(Shown::Otherwise)), Some(Line::Lost));
            assert_eq!(line(After::Elsewhere), Some(Line::Lost));
        }
        let key = key(After::Unread, FIELD);
        let after_key = |in_browser, waited| arrival(Chosen::Nothing, key, in_browser, waited);
        assert_eq!(after_key(app, NOW), None);
        assert_eq!(after_key(app, SOON), Some(Arrival::Untold));
        assert_eq!(after_key(browser, LIMIT), None);
    }

    #[test]
    fn a_text_that_was_sent_or_rewritten_is_no_proof() {
        assert_eq!(shows("hello", "x\n", ""), Shown::Otherwise);
        assert_eq!(shows("hello", "x\n", "hell"), Shown::Otherwise);
        assert_eq!(shows("hello", "x\n", "Hellox\n"), Shown::Otherwise);
        assert_eq!(shows("hello", "x\n", "x\n"), Shown::Otherwise);
        // A field with nothing in it that is empty again looks as if nothing had happened yet.
        assert_eq!(shows("", "x\n", ""), Shown::Part);
    }

    #[test]
    fn the_first_line_replaces_exactly_what_was_selected() {
        let before = Before::new("one two three", "two");
        assert_eq!(before.shows("x\n", "one two three", || None), Shown::Part);
        assert_eq!(before.shows("x\n", "one  three", || None), Shown::Part);
        assert_eq!(before.shows("x\n", "one x three", || None), Shown::Part);
        assert_eq!(before.shows("x\n", "one x\n three", || None), Shown::All);
        assert_eq!(
            before.shows("x\n", "one twox\n three", || None),
            Shown::Otherwise
        );
        assert_eq!(
            before.shows("x\n", "x\ntwo three", || None),
            Shown::Otherwise
        );
        assert_eq!(
            Before::new("all", "all").shows("x\n", "x\n", || None),
            Shown::All
        );
        // What is said to be selected but is not in the text.
        assert_eq!(
            Before::new("a", "bcd").shows("x\n", "x\n", || None),
            Shown::Otherwise
        );
    }

    #[test]
    fn a_slow_page_gets_longer_to_move_the_keyboard() {
        assert_eq!(pause(Duration::ZERO), PAGE_MOVING);
        assert_eq!(pause(USUAL), PAGE_MOVING);
        assert_eq!(pause(USUAL + PAGE_MOVING), PAGE_MOVING * 2);
        assert_eq!(pause(LIMIT), PAGE_MOVING + LONGEST_EXTRA);
    }

    #[test]
    fn a_machine_that_stood_still_does_not_count_as_a_slow_page() {
        let late = |looks: &[u64]| {
            let mut lateness = Lateness::default();
            for at in looks {
                lateness.look(Duration::from_millis(*at));
            }
            lateness.late.as_millis()
        };
        assert_eq!(late(&[0]), 0);
        assert_eq!(late(&[0, 20, 40, 300]), 300);
        assert_eq!(late(&[0, 20, 4_020, 4_040]), 540);
        assert_eq!(late(&[0, 1_500, 3_000]), 1_000);
    }

    const WHOLE: Duration = Duration::from_secs(12);

    #[test]
    fn a_wait_leaves_time_for_what_follows_it() {
        assert_eq!(wait(WHOLE), Some(LIMIT));
        assert_eq!(wait(PAGE_MOVING + LAST_LOOKS), Some(Duration::ZERO));
        assert_eq!(wait(LAST_LOOKS), None);
    }

    /// How much is left of the time for the last wait when each line takes this long.
    fn spare(lines: u32, each: Duration) -> Option<Duration> {
        let begins = each * (lines - 2);
        wait_begins(WHOLE)?.checked_sub(begins)
    }

    #[test]
    fn the_longest_text_has_two_seconds_to_spare_on_a_busy_computer() {
        let refused = |lines| no_room(lines, "lines", true, WHOLE, WHOLE);
        assert_eq!((1..=10).find_map(refused), None);
        for lines in [11, 13, 5_000] {
            assert!(refused(lines).is_some_and(|why| why.contains("at most 10 fit.")));
        }
        let busy = USUAL + PAGE_MOVING + LOOKS;
        assert_eq!(busy, Duration::from_secs(1));
        assert!(spare(10, busy) >= Some(SPARE) && spare(11, busy) < Some(SPARE));
        // What was allowed before did not fit at all.
        assert_eq!(spare(13, busy), None);
        // A field that shows nothing takes longer for each line.
        let unshown = |lines| no_room(lines, "lines", false, WHOLE, WHOLE);
        assert_eq!(unshown(8), None);
        assert!(unshown(9).is_some_and(|why| why.contains("at most 8 fit.")));
    }

    #[test]
    fn a_slow_app_is_not_called_too_many_lines() {
        let late = Duration::from_secs(8);
        // The spare time is there to be used.
        assert_eq!(no_room(10, "lines", true, WHOLE - SPARE, WHOLE), None);
        let slow = no_room(10, "lines", true, late, WHOLE).unwrap();
        assert!(slow.starts_with("The app was slow") && slow.contains("only 8 of 10 lines"));
        assert_eq!(no_room(8, "lines", true, late, WHOLE), None);
        assert_eq!(no_room(1, "lines", true, Duration::ZERO, WHOLE), None);
        let many = no_room(11, "parts", true, late, WHOLE).unwrap();
        assert!(many.starts_with("Too many parts"));
    }

    const FIELD: bool = true;
    const NOW: Duration = Duration::ZERO;

    fn key(after: After, in_field: bool) -> Last {
        Last::Key {
            after: Some(after),
            in_field,
        }
    }

    #[test]
    fn a_click_where_no_field_is_keeps_the_wait_for_an_earlier_key() {
        for last in [
            Last::Lost,
            key(After::Unread, FIELD),
            key(After::Same(Shown::Otherwise), FIELD),
        ] {
            assert_eq!(arrival(Chosen::Nothing, last, true, LIMIT), None);
            for waited in [NOW, SOON, TEXT_LIMIT - Duration::from_millis(1)] {
                assert_eq!(arrival(Chosen::Other, last, true, waited), None);
            }
            assert_eq!(
                arrival(Chosen::Other, last, true, TEXT_LIMIT),
                Some(Arrival::Unshown)
            );
            // A field that was clicked is still waited for.
            let clicked = Chosen::Field {
                has_keyboard: false,
            };
            assert_eq!(arrival(clicked, last, true, LIMIT), None);
        }
    }

    /// Return in a field for a name, then a click on nothing while the page is busy for 800 ms, and
    /// then the page moves the keyboard to its password field.
    #[test]
    fn a_click_on_nothing_does_not_let_text_overtake_a_slow_page() {
        for ms in (0..3_000).step_by(15) {
            let after = if ms < 800 {
                After::Unread
            } else {
                After::Elsewhere
            };
            let seen = arrival(
                Chosen::Other,
                key(after, FIELD),
                true,
                Duration::from_millis(ms),
            );
            assert_eq!(seen, (ms >= 800).then_some(Arrival::Proven), "{ms} ms");
        }
        // A busier page is still waited for after the time that is enough elsewhere.
        let late = Duration::from_millis(2_900);
        assert_eq!(
            arrival(Chosen::Other, key(After::Unread, FIELD), true, late),
            None
        );
    }

    #[test]
    fn a_key_on_something_without_text_ends_its_own_wait() {
        let last = key(After::Unread, !FIELD);
        assert_eq!(arrival(Chosen::Nothing, last, true, NOW), None);
        assert_eq!(
            arrival(Chosen::Nothing, last, true, SOON),
            Some(Arrival::Untold)
        );
    }

    #[test]
    fn a_key_after_which_another_element_has_the_keyboard_is_handled() {
        for in_field in [true, false] {
            let last = key(After::Elsewhere, in_field);
            assert_eq!(
                arrival(Chosen::Nothing, last, true, NOW),
                Some(Arrival::Proven)
            );
        }
    }

    #[test]
    fn text_in_a_field_that_cannot_be_read_holds_nothing_up() {
        let unread = Last::Text(Some(After::Unread));
        assert_eq!(
            arrival(Chosen::Nothing, unread, true, NOW),
            Some(Arrival::Untold)
        );
        let part = Last::Text(Some(After::Same(Shown::Part)));
        assert_eq!(arrival(Chosen::Nothing, part, true, NOW), None);
        assert_eq!(
            arrival(Chosen::Nothing, part, true, SOON),
            Some(Arrival::Untold)
        );
    }

    #[test]
    fn a_key_that_types_nothing_is_not_shown_by_a_field_that_was_cleared() {
        let selected = Before::new("sample", "sample");
        assert_eq!(selected.shows("", "", || None), Shown::Part);
        assert_eq!(selected.shows("", "sample", || None), Shown::Part);
    }
}
