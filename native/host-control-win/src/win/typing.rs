//! Typing text, with a look at what has the keyboard before each part of it.

use std::time::{Duration, Instant};

use super::moved::{Mark, Moved};
use super::uia::Automation;
use super::{focus, input, moved};
use crate::decide::{self, CHECK_LIMIT, Need, Typing, stopped};
use crate::note::note;
use crate::permit::Permit;
use crate::proof::{self, Line};
use crate::protocol::{self, ErrorCode, HelperError, TextStroke};

/// How long one text may take, from when its first character can go out. The app waits 15 s in all
/// and the permit ends after 14 s, so a slow start leaves less.
const LIMIT: Duration = Duration::from_millis(12_000);

fn need_of(has_tab: bool) -> Need {
    if has_tab { Need::WriteTab } else { Need::Write }
}

/// Types `text`. Return can bring up a password field, and so can Space on a button, so what has
/// the keyboard is checked again after each one, and in a page not before the field shows the new
/// line. `moved` is what could last have moved the keyboard before this, and then what this did.
pub fn type_text(
    automation: Option<&Automation>,
    permit: &Permit,
    text: &str,
    moved: &mut Option<Moved>,
) -> Result<(), HelperError> {
    let page = automation.filter(|_| focus::in_page(automation));
    moved::settle(moved.as_ref(), page, permit)?;
    // Takes a while, so it goes before the look at what has the keyboard. That one answers first, as
    // it may name the password field.
    let several = protocol::text_pieces(text, false).len() > 1;
    let may_have_password =
        several && focus::in_browser() && page.is_some_and(|page| !focus::no_password_near(page));
    focus::check(automation, need_of(text.contains('\t')), None)?;
    let on_button = text.contains(' ') && focus::on_button(automation, CHECK_LIMIT);
    let pieces = protocol::text_pieces(text, on_button);
    if may_have_password {
        // A page can move the keyboard after each line, and the browser tells of that late.
        return Err(HelperError::new(
            ErrorCode::Unsupported,
            "The page has or may have a password field, so a text with line breaks is not typed there. Nothing was typed. Set the text of the field instead, or type one line at a time.",
        ));
    }
    let mut mark = match page {
        Some(page) => {
            let mark = Mark::take(page, typed(&pieces, 0), CHECK_LIMIT, CHECK_LIMIT * 2);
            match mark.as_ref().map(Mark::typing) {
                Some(Typing::Secure) => return Err(decide::secure_field()),
                Some(Typing::Unclear) => return Err(unclear()),
                _ => {}
            }
            // Only a second line needs to know what the field held before the first.
            if mark.is_none() && pieces.len() > 1 {
                return Err(unclear());
            }
            mark
        }
        None => None,
    };
    let deadline = permit.until().min(Instant::now() + LIMIT);
    let left = || deadline.saturating_duration_since(Instant::now());
    // In a browser a line that is not shown ends the typing anyway.
    let is_shown = |mark: &Mark| mark.is_shown() || focus::in_browser();
    let unit = if on_button { "parts" } else { "lines" };
    if let Some(why) = mark
        .as_ref()
        .and_then(|mark| proof::no_room(pieces.len(), unit, is_shown(mark), left(), LIMIT))
    {
        return Err(HelperError::new(ErrorCode::Unsupported, why));
    }
    *moved = None;
    for (at, piece) in pieces.iter().enumerate() {
        // What had gone out when typing ends here.
        let sent = |part| Sent {
            lines: at,
            of: pieces.len(),
            unit,
            part,
        };
        if at > 0 {
            let short = |error| cut_short(sent(false), error);
            let need = need_of(protocol::has_tab(piece));
            match (page, &mark) {
                (Some(page), Some(line)) => {
                    let begun = Instant::now();
                    let next = next_line(page, permit, line, need, typed(&pieces, at), &left);
                    let next = in_time(next, left());
                    if next.is_err() {
                        note(
                            "typing",
                            format_args!(
                                "nothing follows line {at}: ended after {} ms, {} ms were left",
                                begun.elapsed().as_millis(),
                                left().as_millis(),
                            ),
                        );
                    }
                    mark = Some(next.map_err(short)?);
                }
                // A page came up in another app.
                _ if focus::in_browser() => return Err(short(None)),
                _ => {
                    let pause = decide::line_pause(left(), pieces.len() - at)
                        .ok_or_else(|| short(Some(no_time())))?;
                    if !permit.rest(pause) {
                        return Err(short(Some(stopped())));
                    }
                    let checked = focus::check_again(automation, need, left()).map_err(Some);
                    // The text was not split for a button that got the keyboard only now.
                    let is_split = on_button || !has_space(piece);
                    let checked = checked.and_then(|()| {
                        let on_button =
                            !is_split && focus::on_button(automation, CHECK_LIMIT.min(left()));
                        if on_button { Err(None) } else { Ok(()) }
                    });
                    in_time(checked, left()).map_err(short)?;
                }
            }
        }
        let moves = moves(piece) || (on_button && has_space(piece));
        for (part_at, part) in protocol::text_parts(piece).into_iter().enumerate() {
            let went = if permit.begin() {
                // Also when it fails: a part of it may have gone out.
                *moved = Some(Moved::by_text(mark.clone(), moves, page.is_some()));
                input::send(&input::text_inputs(part))
            } else {
                Err(stopped())
            };
            if at == 0 && part_at == 0 {
                went?;
            } else {
                went.map_err(|error| cut_short(sent(true), Some(error)))?;
            }
        }
    }
    Ok(())
}

/// Waits until the page has handled the Return at the end of `line`, and gives the field for the
/// next one. Only the same field with exactly that line added will do, or in another app than a
/// browser the same field if it cannot be read: a page that sent, cleared or
/// changed the text, or moved the keyboard, may have done so before the Return or because of it.
/// Fails with the answer of the check, if that was the reason. None of its looks goes on after `left`.
fn next_line(
    page: &Automation,
    permit: &Permit,
    line: &Mark,
    need: Need,
    typed: String,
    left: &impl Fn() -> Duration,
) -> Result<Mark, Option<HelperError>> {
    let limit = proof::wait(left()).ok_or_else(|| Some(no_time()))?;
    let seen = line.wait(page, limit, left(), permit);
    let proven = Instant::now();
    let is_late = seen.is_none() && proof::wait(left()).is_none();
    let pause = match &seen {
        Some((seen, late)) if seen.line == Line::Shown => proof::pause(*late),
        _ => Duration::ZERO,
    };
    let Some(longest) = permit.rested(pause.min(left())) else {
        return Err(Some(stopped()));
    };
    // This one also tells whether a password field was the reason.
    focus::check_again(Some(page), need, left()).map_err(Some)?;
    if is_late {
        return Err(Some(no_time()));
    }
    let (seen, _) = seen.ok_or_else(|| Some(not_shown()))?;
    if seen.line == Line::Lost {
        return Err(None);
    }
    let mut next = Mark::take(page, typed, CHECK_LIMIT, left()).ok_or(None)?;
    if next.follows(page, line, &seen, left()) {
        let ms = |time: Duration| time.as_millis();
        note(
            "typing",
            format_args!(
                "line shown, pause {} ms, longest step {} ms, next line {} ms after it showed",
                ms(pause),
                ms(longest),
                ms(proven.elapsed()),
            ),
        );
        Ok(next)
    } else {
        Err(None)
    }
}

/// Nothing more goes out once the time is up. A look that was given up for that says only that the
/// field is unclear.
fn in_time<T>(
    next: Result<T, Option<HelperError>>,
    left: Duration,
) -> Result<T, Option<HelperError>> {
    match next {
        Err(Some(error)) if error.code == ErrorCode::SecureField => Err(Some(error)),
        _ if left.is_zero() => Err(Some(no_time())),
        next => next,
    }
}

fn typed(pieces: &[Vec<TextStroke>], at: usize) -> String {
    pieces
        .get(at)
        .map_or_else(String::new, |piece| protocol::typed_text(piece))
}

fn moves(piece: &[TextStroke]) -> bool {
    protocol::has_tab(piece) || protocol::typed_text(piece).ends_with('\n')
}

fn has_space(piece: &[TextStroke]) -> bool {
    protocol::typed_text(piece).contains(' ')
}

fn unclear() -> HelperError {
    HelperError::new(
        ErrorCode::InputFailed,
        "It is not clear which field has the keyboard, so nothing was typed.",
    )
}

fn no_time() -> HelperError {
    HelperError::new(ErrorCode::InputFailed, "There was no time left for it.")
}

fn not_shown() -> HelperError {
    HelperError::new(ErrorCode::InputFailed, "The page did not show it in time.")
}

/// How much went out before the text ended early.
#[derive(Clone, Copy)]
struct Sent {
    lines: usize,
    of: usize,
    /// What was counted: a text for a button ends after each Space, not only after each line.
    unit: &'static str,
    /// Whether some of the next line may have gone out as well.
    part: bool,
}

/// Always `input_failed`, the one code that says a part was typed. It tells how much went out, so
/// that nobody types it twice.
fn cut_short(sent: Sent, error: Option<HelperError>) -> HelperError {
    let Sent {
        lines,
        of,
        unit,
        part,
    } = sent;
    let why = match error {
        Some(error) if error.code == ErrorCode::SecureField => {
            "A password field got the keyboard, so typing ended early"
        }
        Some(error) if error == stopped() => "The operation was stopped, so typing ended early",
        Some(error) if error == no_time() => "There was no time left, so typing ended early",
        Some(error) if error == not_shown() => {
            "The page did not show the last line in time, so typing ended early"
        }
        _ => "Typing ended early",
    };
    let part = if part {
        ", and maybe a part of the next"
    } else {
        ""
    };
    HelperError::new(
        ErrorCode::InputFailed,
        format!(
            "{why}: {lines} of {of} {unit} were sent{part}. Look at the field before typing the rest, and do not send these {unit} again."
        ),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nothing_goes_out_once_the_time_is_up() {
        let some = Duration::from_millis(1);
        assert_eq!(in_time(Ok(1), some), Ok(1));
        assert_eq!(in_time::<()>(Err(None), some), Err(None));
        assert_eq!(in_time(Ok(1), Duration::ZERO), Err(Some(no_time())));
        // A look without time to answer calls the field unclear.
        for unanswered in [None, Some(unclear())] {
            let next = in_time::<()>(Err(unanswered), Duration::ZERO);
            assert_eq!(next, Err(Some(no_time())));
        }
        // A password field is always named.
        let secure = in_time::<()>(Err(Some(decide::secure_field())), Duration::ZERO);
        assert_eq!(secure, Err(Some(decide::secure_field())));
    }
}
