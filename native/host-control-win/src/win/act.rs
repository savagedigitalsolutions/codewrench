//! Doing something to one element, through the pattern it offers and never by clicking at it.

use std::cell::Cell;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant};

use ::windows::Win32::Foundation::{E_ABORT, HWND};
use ::windows::Win32::UI::Accessibility::*;
use ::windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
use ::windows::core::{BSTR, Interface, Result as WindowsResult};

use super::elements::{self, Listed};
use super::uia::{self, Automation};
use super::{browser, window_list, windows};
use crate::bounded;
use crate::decide::{
    self, Node, action_error, gave_up, not_offered, outcome_unknown, secure_field, set_text,
    silent_app, silent_checks, stale_element, stopped,
};
use crate::hands::{Action, Element, Expect, Role, Target};
use crate::note::note;
use crate::permit::Permit;
use crate::protocol::{ErrorCode, HelperError};

const CHECK_LIMIT: Duration = Duration::from_millis(2_500);
/// Chromium tells nobody about a change to its page for up to 150 ms, or 350 ms while the page
/// loads. Until then an element looks as it was, so in a page it has to look that way for longer.
const QUIET: Duration = Duration::from_millis(500);
/// A press that opens a dialog may only return once the dialog closes.
const ACTION_LIMIT: Duration = Duration::from_millis(3_000);
/// How long a change may take to show.
const SETTLE_LIMIT: Duration = Duration::from_millis(400);
const WRITE_LIMIT: Duration = Duration::from_millis(6_000);
pub const READBACK_LIMIT: Duration = Duration::from_millis(1_200);
pub const POLL: Duration = Duration::from_millis(40);

/// How long one try may take to bring the window to the front and the focus to the element, and to scroll where the focus cannot go.
const FOCUS_LIMIT: Duration = Duration::from_millis(1_000);
const SCROLLED: Duration = Duration::from_millis(60);

/// In a page the action has to follow this soon after the browser was asked to tell what it knows,
/// or what the checks saw is too old. They are made again until they were quick enough.
const FRESH: Duration = Duration::from_millis(20);
const FRESH_LIMIT: Duration = Duration::from_millis(1_500);
/// A try can end at once, as when the browser refuses the focus.
const BETWEEN_TRIES: Duration = Duration::from_millis(10);
/// A window that comes to the front does so well within this.
const ASK_AGAIN: Duration = Duration::from_millis(200);

/// Reads the element and makes the checks the contract puts before any action. `ready` gets
/// everything for `action` ready, so that nothing is left to ask before it follows, at once and on
/// the same thread. Nothing in the page is touched once `permit` has ended.
fn checked<T>(
    automation: &Automation,
    listed: &Listed,
    pid: u32,
    expect: &Expect,
    action: Action,
    permit: &Permit,
    ready: impl Fn(&IUIAutomationElement, &Node) -> Result<T, HelperError>,
) -> Result<(Node, T), HelperError> {
    let element = || {
        let (element, node) = elements::state(automation, listed, pid)?;
        node.check(expect)?;
        offers(&node, action)?;
        Ok((element, node))
    };
    let stays_put = !matches!(action, Action::Focus | Action::ScrollIntoView);
    let until = Instant::now() + QUIET;
    // Nothing has been touched yet, so an app that is slow to answer has all of the time there is
    // for the checks. A machine can stand still for longer than any one of them should take.
    let give_up = until + CHECK_LIMIT;
    let unanswered = Unanswered::new();
    let more = || {
        unanswered.count();
        thread::sleep(POLL);
        Instant::now() < give_up
    };
    let look = || {
        let looked = || {
            let (element, node) = element()?;
            if stays_put {
                elements::same_size(listed, &element)?;
            }
            let signs = elements::in_place(automation, listed, give_up)?;
            Ok((element, node, signs))
        };
        decide::patiently(looked, more)
    };
    let window = HWND(listed.window as _);
    // The page of a minimised window cannot be checked, and no action brings such a window back.
    let is_minimised = || listed.is_in_page() && stays_put && windows::is_minimised(window);
    if is_minimised() {
        // What is wrong with the element itself comes first.
        decide::patiently(element, more)?;
        return Err(minimised());
    }
    let (seen, node, signs) = decide::stays(look, || {
        let more = listed.is_in_page() && Instant::now() < until;
        if more {
            thread::sleep(POLL);
        }
        more
    })?;
    let ready = decide::patiently(|| ready(&seen, &node), more)?;
    // Its note takes time to write, and there is none between the last look and the action.
    drop(unanswered);
    if !listed.is_in_page() || !stays_put {
        return Ok((node, ready));
    }
    let moves = Moves::new(window, pid);
    let attempt = || {
        let Some(told) = catch_up(automation, &seen, permit, &moves) else {
            // Gone, or a browser too busy to answer. The first has its own answer.
            element()?;
            return Ok(None);
        };
        // The focus can scroll the page and change how a button looks, so this is where it is from
        // now on.
        let (now, _) = element()?;
        let spot = elements::spot(automation, &now, &signs);
        elements::still_in_place(automation, listed, &signs)?;
        let (now, node) = element()?;
        if !spot.is_same(&elements::spot(automation, &now, &signs)) {
            return Err(stale_element());
        }
        if told.elapsed() > FRESH {
            return Ok(None);
        }
        // Writing takes time too, so what was seen has to be fresh after it.
        moves.note();
        Ok((told.elapsed() <= FRESH).then_some(node))
    };
    let until = Instant::now() + FRESH_LIMIT;
    while Instant::now() < until {
        if !permit.holds() {
            return Err(stopped());
        }
        if is_minimised() {
            return Err(minimised());
        }
        match attempt() {
            Ok(Some(node)) => return Ok((node, ready)),
            Ok(None) => {}
            // No answer in time says nothing about the element, so it is one more try.
            Err(error) if error.code == ErrorCode::CaptureFailed => {}
            Err(error) => return Err(error),
        }
        thread::sleep(BETWEEN_TRIES);
    }
    Err(HelperError::new(
        ErrorCode::CaptureFailed,
        "The browser answers too slowly to be sure of this element. Nothing was pressed or written. The keyboard may have moved.",
    ))
}

fn minimised() -> HelperError {
    HelperError::new(
        ErrorCode::CaptureFailed,
        "The window is minimised, so its page cannot be checked. Nothing was pressed or written.",
    )
}

/// How often the checks got no answer in time, for a single note about it once they are over.
struct Unanswered {
    begun: Instant,
    times: Cell<usize>,
}

impl Unanswered {
    fn new() -> Self {
        Unanswered {
            begun: Instant::now(),
            times: Cell::new(0),
        }
    }

    fn count(&self) {
        self.times.set(self.times.get() + 1);
    }
}

impl Drop for Unanswered {
    fn drop(&mut self) {
        if self.times.get() > 0 {
            note(
                "act",
                format_args!(
                    "no answer to the checks {} times, over after {} ms",
                    self.times.get(),
                    self.begun.elapsed().as_millis()
                ),
            );
        }
    }
}

/// The window of an element whose focus is moved, and how that went over all tries of one action,
/// for a single note about it. It is written at the end, whatever the end is, and only when
/// something was out of the ordinary.
struct Moves {
    window: HWND,
    pid: u32,
    begun: Instant,
    asked: Cell<usize>,
    told: Cell<usize>,
    /// It was asked to the front, and the browser was not told to look again since it came.
    is_news: Cell<bool>,
    in_front: Cell<Option<Duration>>,
    showed: Cell<bool>,
    missed: Cell<usize>,
    noted: Cell<bool>,
}

impl Moves {
    fn new(window: HWND, pid: u32) -> Self {
        Moves {
            window,
            pid,
            begun: Instant::now(),
            asked: Cell::new(0),
            told: Cell::new(0),
            is_news: Cell::new(false),
            in_front: Cell::new(None),
            showed: Cell::new(false),
            missed: Cell::new(0),
            noted: Cell::new(false),
        }
    }

    /// Only the window itself counts. While a covered browser gets the focus its page area can be in
    /// front alone, taken out of the window by a browser that hides its page at that moment.
    fn is_in_front(&self) -> bool {
        unsafe { GetForegroundWindow() == self.window }
    }

    /// Puts the window in front, and answers whether it had to come there. A browser would do it
    /// for a moved focus, but says nothing when that came to nothing.
    fn bring_window(&self, permit: &Permit, until: Instant) -> Option<bool> {
        let came = decide::bring_forward(&Rising {
            moves: self,
            permit,
            until,
        });
        if came.is_none() {
            self.in_front.set(None);
        } else if self.is_news.take() {
            // It can also have come only after the try that asked had ended.
            self.in_front.set(Some(self.begun.elapsed()));
            // One that hid its page while it was covered can go on hiding it in plain sight.
            if browser::look_again(self.window) {
                self.told.set(self.told.get() + 1);
            }
        }
        came
    }

    fn count(&self, showed: bool) {
        self.showed.set(showed);
        if !showed {
            self.missed.set(self.missed.get() + 1);
            // What was written before this is no longer how it ended.
            self.noted.set(false);
        }
    }

    fn note(&self) {
        let (asked, missed) = (self.asked.get(), self.missed.get());
        if self.noted.get() || (asked == 0 && missed == 0) {
            return;
        }
        self.noted.set(true);
        let window = match self.in_front.get() {
            Some(after) => format!("in front after {} ms", after.as_millis()),
            None if asked == 0 => "in front all along".to_owned(),
            None => "not in front".to_owned(),
        };
        let how = if self.showed.get() {
            "showed"
        } else {
            "did not show"
        };
        note(
            "act",
            format_args!(
                "the window was {window}, asked {asked} times, told to look again {} times; the focus {how} after {} ms; {missed} tries without it",
                self.told.get(),
                self.begun.elapsed().as_millis()
            ),
        );
    }
}

/// The window of `moves` on its way to the front, for as long as it may still be moved there.
struct Rising<'a> {
    moves: &'a Moves,
    permit: &'a Permit,
    until: Instant,
}

impl decide::Window for Rising<'_> {
    fn is_in_front(&self) -> bool {
        self.moves.is_in_front()
    }

    fn is_minimised(&self) -> bool {
        windows::is_minimised(self.moves.window)
    }

    fn may_rise(&self) -> bool {
        Instant::now() < self.until
            && self.permit.holds()
            && window_list::belongs(self.moves.window, self.moves.pid)
    }

    fn ask(&self) {
        self.moves.asked.set(self.moves.asked.get() + 1);
        self.moves.is_news.set(true);
        windows::ask_for_front(self.moves.window);
        let again = self.until.min(Instant::now() + ASK_AGAIN);
        while !self.is_in_front() && Instant::now() < again {
            thread::sleep(Duration::from_millis(1));
        }
    }
}

impl Drop for Moves {
    fn drop(&mut self) {
        self.note();
    }
}

/// Runs `work` on its own thread. `work` calls what it is given once its checks are over, and has
/// `limit` from then on. Nothing when that was not enough.
fn run<T: Send + 'static>(
    limit: Duration,
    permit: &Permit,
    work: impl FnOnce(&dyn Fn()) -> Result<T, HelperError> + Send + 'static,
) -> Option<Result<T, HelperError>> {
    let (sender, checks) = mpsc::sync_channel(1);
    let running = bounded::begin(move || {
        work(&|| {
            let _ = sender.try_send(());
        })
    });
    let Some(running) = running else {
        return Some(Err(silent_app()));
    };
    let late =
        checks.recv_timeout(CHECK_LIMIT + QUIET + FRESH_LIMIT) == Err(RecvTimeoutError::Timeout);
    if late {
        return (!permit.withdraw()).then(|| Err(silent_checks()));
    }
    running.recv_timeout(limit).ok()
}

fn offers(node: &Node, action: Action) -> Result<(), HelperError> {
    let offered = match action {
        Action::ShowMenu => decide::offers_menu(node),
        _ => node.actions.contains(&action),
    };
    if offered {
        Ok(())
    } else if action == Action::SetText {
        Err(HelperError::new(
            ErrorCode::Unsupported,
            "This field does not take text that way.",
        ))
    } else {
        Err(not_offered())
    }
}

/// Makes the browser tell what it knows of its page now. A change to the page would otherwise
/// show up to 150 ms late, and a press in that time could land on what took the element's place.
/// Chromium reports a moved focus at once and everything held back with it, so once the element
/// has the focus, all that changed before is there to see. A press moves the focus there anyway.
/// Answers when it asked: whatever changed later may not have been told. Nothing when the browser
/// did not show the focus moving, as what it shows of the page can then be of any age, and when
/// `permit` has ended.
fn catch_up(
    automation: &Automation,
    element: &IUIAutomationElement,
    permit: &Permit,
    moves: &Moves,
) -> Option<Instant> {
    let told = if uia::is(element, UIA_IsKeyboardFocusablePropertyId) {
        let until = Instant::now() + FOCUS_LIMIT;
        let came = moves.bring_window(permit, until);
        came.and_then(|came| move_focus(automation, element, permit, came, until))
    } else {
        scroll_to(element, permit)
    };
    moves.count(told.is_some());
    told
}

/// Scrolls to an element that cannot have the focus, wherever its window is. That brings the same
/// news, but nothing says when it has arrived.
fn scroll_to(element: &IUIAutomationElement, permit: &Permit) -> Option<Instant> {
    if !permit.holds() {
        return None;
    }
    unsafe {
        if let Ok(pattern) =
            element.GetCurrentPatternAs::<IUIAutomationScrollItemPattern>(UIA_ScrollItemPatternId)
        {
            let _ = pattern.ScrollIntoView();
        }
    }
    thread::sleep(SCROLLED);
    Some(Instant::now())
}

/// Moves the focus to the element. `came` says that its window was behind until now.
fn move_focus(
    automation: &Automation,
    element: &IUIAutomationElement,
    permit: &Permit,
    came: bool,
    until: Instant,
) -> Option<Instant> {
    let has_focus = || {
        automation
            .refresh(element)
            .map(|now| uia::is(&now, UIA_HasKeyboardFocusPropertyId))
            .ok()
    };
    let focus = |target: &IUIAutomationElement, wanted: bool| {
        // The news is at least as new as this. It can have been on its way for as long as it took
        // to arrive, so the time it was seen says nothing about its age.
        let asked = Instant::now();
        if !permit.holds() {
            return None;
        }
        unsafe { target.SetFocus() }.ok()?;
        while Instant::now() < until {
            if has_focus()? == wanted {
                return Some(asked);
            }
            thread::sleep(Duration::from_millis(1));
        }
        None
    };
    // Only a focus that moves is reported. In a window that comes to the front the element can
    // have had it all along, so there it has to move too.
    let front = unsafe { GetForegroundWindow() };
    if !came && !has_focus()? {
        let told = focus(element, true)?;
        if unsafe { GetForegroundWindow() } == front {
            return Some(told);
        }
    }
    focus(&automation.page_of(element)?, false)?;
    focus(element, true)
}

/// Asked right before each call that changes something.
pub fn allowed(permit: &Permit) -> WindowsResult<()> {
    if permit.begin() {
        Ok(())
    } else {
        Err(E_ABORT.into())
    }
}

/// `permit` is the one that `allowed` was asked with before the call that failed.
pub fn app_error(error: &::windows::core::Error, permit: &Permit) -> HelperError {
    action_error(error.code().0 as u32, permit.begun())
}

/// Does `action` and answers the element as it is afterwards, or nothing when it is gone.
pub fn act(
    automation: &Automation,
    listed: Listed,
    target: &Target,
    expect: &Expect,
    action: Action,
    permit: &Permit,
) -> Result<Option<Element>, HelperError> {
    let before = {
        let (automation, listed, expect) = (automation.clone(), listed.clone(), expect.clone());
        let (pid, worker) = (target.pid, permit.clone());
        run(ACTION_LIMIT, permit, move |begins| {
            // The element can go away while its own action runs, as a dialog's button does. Nobody
            // can tell that from one that went away just before.
            let failed = |error| app_error(&error, &worker);
            let ready =
                |element: &_, node: &Node| prepare(element, node.role, action).map_err(failed);
            let (before, perform) =
                checked(&automation, &listed, pid, &expect, action, &worker, ready)?;
            begins();
            allowed(&worker).and_then(|()| perform()).map_err(failed)?;
            Ok(before)
        })
        .unwrap_or_else(|| Err(gave_up(permit)))?
    };
    settled(automation, listed, target, before).ok_or_else(|| {
        outcome_unknown(
            "The action was sent, but the app stopped answering afterwards. List the window again before anything else.",
        )
    })
}

/// Waits a moment for the element to change. Nothing when the app does not answer.
fn settled(
    automation: &Automation,
    listed: Listed,
    target: &Target,
    before: Node,
) -> Option<Option<Element>> {
    let (automation, pid) = (automation.clone(), target.pid);
    let reference = target.reference.clone();
    bounded::within(CHECK_LIMIT, move || {
        let deadline = Instant::now() + SETTLE_LIMIT;
        loop {
            // Gone, or a different process now: either way it is not there any more.
            let (element, mut node) = elements::state(&automation, &listed, pid).ok()?;
            if node != before || Instant::now() >= deadline {
                node.value = automation.value(&element);
                node.link_scheme = listed.link_scheme(&automation, &element);
                return Some(node.alone(&reference));
            }
            thread::sleep(POLL);
        }
    })
}

type Perform = Box<dyn FnOnce() -> WindowsResult<()>>;

/// `action` with nothing left to ask the app. The caller asks for permission right before it.
fn prepare(element: &IUIAutomationElement, role: Role, action: Action) -> WindowsResult<Perform> {
    unsafe {
        Ok(match action {
            Action::Press => pressing(element, role)?,
            Action::Focus => {
                let element = element.clone();
                Box::new(move || element.SetFocus())
            }
            Action::ShowMenu => {
                let element: IUIAutomationElement3 = element.cast()?;
                Box::new(move || element.ShowContextMenu())
            }
            Action::Expand => {
                let pattern: IUIAutomationExpandCollapsePattern =
                    element.GetCurrentPatternAs(UIA_ExpandCollapsePatternId)?;
                Box::new(move || pattern.Expand())
            }
            Action::Select => {
                let pattern: IUIAutomationSelectionItemPattern =
                    element.GetCurrentPatternAs(UIA_SelectionItemPatternId)?;
                Box::new(move || pattern.Select())
            }
            Action::ScrollIntoView => {
                let pattern: IUIAutomationScrollItemPattern =
                    element.GetCurrentPatternAs(UIA_ScrollItemPatternId)?;
                Box::new(move || pattern.ScrollIntoView())
            }
            Action::SetText => Box::new(|| Ok(())),
        })
    }
}

pub fn press(element: &IUIAutomationElement, role: Role, permit: &Permit) -> WindowsResult<()> {
    let perform = pressing(element, role)?;
    allowed(permit)?;
    perform()
}

/// What a click on the element would do, through whichever pattern stands for it.
fn pressing(element: &IUIAutomationElement, role: Role) -> WindowsResult<Perform> {
    unsafe {
        if uia::is(element, UIA_IsInvokePatternAvailablePropertyId) {
            let pattern: IUIAutomationInvokePattern =
                element.GetCurrentPatternAs(UIA_InvokePatternId)?;
            return Ok(Box::new(move || pattern.Invoke()));
        }
        if uia::is(element, UIA_IsTogglePatternAvailablePropertyId) {
            let pattern: IUIAutomationTogglePattern =
                element.GetCurrentPatternAs(UIA_TogglePatternId)?;
            return Ok(Box::new(move || pattern.Toggle()));
        }
        if uia::is(element, UIA_IsSelectionItemPatternAvailablePropertyId)
            && matches!(
                role,
                Role::Radio | Role::Tab | Role::ListItem | Role::MenuItem
            )
        {
            let pattern: IUIAutomationSelectionItemPattern =
                element.GetCurrentPatternAs(UIA_SelectionItemPatternId)?;
            return Ok(Box::new(move || pattern.Select()));
        }
        let pattern: IUIAutomationExpandCollapsePattern =
            element.GetCurrentPatternAs(UIA_ExpandCollapsePatternId)?;
        let collapsed = pattern.CurrentExpandCollapseState()? == ExpandCollapseState_Collapsed;
        Ok(Box::new(move || {
            if collapsed {
                pattern.Expand()
            } else {
                pattern.Collapse()
            }
        }))
    }
}

struct TextField {
    automation: Automation,
    element: IUIAutomationElement,
    pattern: IUIAutomationValuePattern,
    /// Windows' own fields break lines with two characters, web pages with one.
    line_break: &'static str,
    permit: Permit,
}

impl TextField {
    /// The field could have become a password field since it was last looked at.
    fn check(&self) -> Result<(), HelperError> {
        let element = self
            .automation
            .refresh(&self.element)
            .map_err(|error| elements::unread(&error))?;
        if uia::flag(&element, UIA_IsPasswordPropertyId) != Some(false) {
            return Err(secure_field());
        }
        Ok(())
    }
}

impl decide::Field for TextField {
    fn read(&mut self) -> Result<String, HelperError> {
        self.check()?;
        unsafe { self.pattern.CurrentValue() }
            .map(|value| String::from_utf16_lossy(&value))
            .map_err(|_| silent_app())
    }

    fn write(&mut self, text: &str) -> Result<(), HelperError> {
        self.check()?;
        let text = text.replace("\r\n", "\n").replace('\r', "\n");
        let text = text.replace('\n', self.line_break);
        // Looking at the field can take so long that the caller has given up.
        if !self.permit.holds() {
            return Err(stopped());
        }
        unsafe { self.pattern.SetValue(&BSTR::from(text)) }
            .map_err(|error| action_error(error.code().0 as u32, true))
    }

    fn comes_to_hold(&mut self, text: &str) -> bool {
        let deadline = Instant::now() + READBACK_LIMIT;
        loop {
            if self.read().is_ok_and(|held| decide::holds(&held, text)) {
                return true;
            }
            if Instant::now() >= deadline {
                return false;
            }
            thread::sleep(POLL);
        }
    }
}

pub fn set(
    automation: &Automation,
    listed: Listed,
    target: &Target,
    expect: &Expect,
    expected: String,
    text: String,
    permit: &Permit,
) -> Result<Element, HelperError> {
    let (automation, expect, pid) = (automation.clone(), expect.clone(), target.pid);
    let reference = target.reference.clone();
    let worker = permit.clone();
    run(WRITE_LIMIT, permit, move |begins| {
        let ready = |element: &IUIAutomationElement, _: &Node| {
            unsafe { element.GetCurrentPatternAs(UIA_ValuePatternId) }
                .map(|pattern| (element.clone(), pattern))
                .map_err(|_| not_offered())
        };
        let (_, (element, pattern)) = checked(
            &automation,
            &listed,
            pid,
            &expect,
            Action::SetText,
            &worker,
            ready,
        )?;
        begins();
        let mut field = TextField {
            automation: automation.clone(),
            line_break: if uia::is_web(&element) { "\n" } else { "\r\n" },
            element,
            pattern,
            permit: worker.clone(),
        };
        set_text(&mut field, &worker, &expected, &text)?;
        let (_, node) = elements::now(&automation, &listed, pid).map_err(|_| {
            outcome_unknown("The text was written, but the field went away afterwards.")
        })?;
        Ok(node.alone(&reference))
    })
    .unwrap_or_else(|| {
        Err(if permit.withdraw() {
            outcome_unknown(
                "The app did not answer in time, and the field may hold the text or part of it.",
            )
        } else {
            HelperError::new(
                ErrorCode::InputFailed,
                "The app did not answer in time. Nothing was written.",
            )
        })
    })
}
