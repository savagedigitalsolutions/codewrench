use std::cell::{Cell, RefCell};

use super::*;
use crate::permit::{LIMIT, Stop};
use crate::protocol::{NAMED_KEYS, answer_line};

fn permit(stop: &Stop) -> Permit {
    stop.permit(std::time::Instant::now(), LIMIT)
}

fn node(role: Role, name: &str, parent: Option<usize>, actions: &[Action]) -> Node {
    Node {
        parent,
        role,
        name: name.into(),
        bounds: Bounds {
            x: 0,
            y: 0,
            width: 10,
            height: 10,
        },
        enabled: true,
        focused: false,
        checked: None,
        selected: None,
        expanded: None,
        secure: false,
        value: None,
        access_key: None,
        link_scheme: None,
        actions: actions.to_vec(),
    }
}

fn names(listed: &[(usize, Element)]) -> Vec<&str> {
    listed
        .iter()
        .map(|(_, element)| element.name.as_str())
        .collect()
}

#[test]
fn what_has_to_stay_is_looked_at_until_the_time_is_over() {
    for (changes_at, waits, expected) in [
        (9, 0, Ok(1)),
        (1, 0, Err(1)),
        (9, 3, Ok(4)),
        (2, 3, Err(2)),
        (4, 3, Err(4)),
    ] {
        let (mut looks, mut left) = (0, waits);
        let result = stays(
            || {
                looks += 1;
                if looks < changes_at {
                    Ok(looks)
                } else {
                    Err(looks)
                }
            },
            || {
                left -= 1;
                left >= 0
            },
        );
        assert_eq!(result, expected);
    }
}

#[test]
fn only_an_app_that_did_not_answer_is_asked_again() {
    for (answer, left, asked) in [
        (Err(silent_app()), 3, 4),
        (Err(silent_app()), 0, 1),
        (Err(stale_element()), 3, 1),
        (Err(secure_field()), 3, 1),
        (Ok(()), 3, 1),
    ] {
        let (mut times, mut left) = (0, left);
        let result = patiently(
            || {
                times += 1;
                answer.clone()
            },
            || {
                left -= 1;
                left >= 0
            },
        );
        assert_eq!((result, times), (answer, asked));
    }
    let mut times = 0;
    let late = patiently(
        || {
            times += 1;
            if times < 3 {
                Err(silent_app())
            } else {
                Ok(times)
            }
        },
        || true,
    );
    assert_eq!(late, Ok(3));
}

/// A window that comes to the front once it was asked `needs` times, and may be asked `may` times.
struct Behind {
    needs: usize,
    may: usize,
    minimised_after: Option<usize>,
    asked: Cell<usize>,
}

impl Window for Behind {
    fn is_in_front(&self) -> bool {
        self.asked.get() >= self.needs
    }

    fn is_minimised(&self) -> bool {
        self.minimised_after
            .is_some_and(|times| self.asked.get() >= times)
    }

    fn may_rise(&self) -> bool {
        self.asked.get() < self.may
    }

    fn ask(&self) {
        self.asked.set(self.asked.get() + 1);
    }
}

#[test]
fn a_window_is_asked_to_the_front_until_it_comes_and_never_when_it_is_minimised() {
    for (needs, may, minimised_after, came, asked) in [
        // In front already, even when nothing may be moved any more.
        (0, 0, None, Some(false), 0),
        (1, 9, None, Some(true), 1),
        (3, 9, None, Some(true), 3),
        // The time was up, someone said stop, or the window is another one by now.
        (1, 0, None, None, 0),
        (3, 2, None, None, 2),
        // Minimised from the start, also as the window in front, and while it was asked.
        (0, 9, Some(0), None, 0),
        (1, 9, Some(0), None, 0),
        (3, 9, Some(1), None, 1),
        (1, 9, Some(1), None, 1),
    ] {
        let window = Behind {
            needs,
            may,
            minimised_after,
            asked: Cell::new(0),
        };
        assert_eq!((bring_forward(&window), window.asked.get()), (came, asked));
    }
}

#[test]
fn text_is_cut_by_utf16_units_and_never_inside_a_character() {
    assert_eq!(cut("abc", 3), "abc");
    assert_eq!(cut("abc", 2), "ab");
    assert_eq!(cut("éé", 1), "é");
    assert_eq!(cut("a😀b", 2), "a");
    assert_eq!(cut("a😀b", 3), "a😀");
    let long = node(Role::Text, &"😀".repeat(200), None, &[]);
    assert_eq!(units(&long.alone("e1").name), 256);
}

#[test]
fn a_listing_skips_layout_and_points_at_the_nearest_listed_container() {
    let nodes = [
        node(Role::Window, "Editor", None, &[]),
        node(Role::Group, "", Some(0), &[Action::ScrollIntoView]),
        node(Role::Button, "Save", Some(1), &[Action::Press]),
        node(Role::Text, "Save", Some(2), &[]),
        node(Role::Text, "Ready", Some(1), &[]),
    ];
    let (listed, truncated) = list(&nodes, None, 400);
    assert!(!truncated);
    assert_eq!(names(&listed), ["Editor", "Save", "Ready"]);
    assert_eq!(listed[1].0, 2);
    assert_eq!(listed[1].1.reference, "e2");
    assert_eq!(listed[1].1.parent.as_deref(), Some("e1"));
    assert_eq!(listed[0].1.parent, None);
}

#[test]
fn too_many_elements_keep_the_useful_ones_in_their_order() {
    let nodes = [
        node(Role::Text, "One", None, &[]),
        node(Role::Button, "Two", None, &[Action::Press]),
        node(Role::Text, "Three", None, &[Action::ScrollIntoView]),
        node(Role::Button, "Four", None, &[Action::Press]),
    ];
    let (listed, truncated) = list(&nodes, None, 3);
    assert!(truncated);
    assert_eq!(names(&listed), ["One", "Two", "Four"]);
    let (listed, truncated) = list(&nodes, None, 4);
    assert!(!truncated);
    assert_eq!(listed.len(), 4);
}

#[test]
fn a_query_needs_every_word_in_the_name_or_in_the_value() {
    let field = Node {
        value: Some("Navy Blue".into()),
        ..node(Role::TextField, "Colour", None, &[Action::SetText])
    };
    let secret = Node {
        secure: true,
        ..field.clone()
    };
    let nodes = [
        node(Role::Button, "Save As", None, &[Action::Press]),
        field,
        secret,
    ];
    let found = |query| list(&nodes, Some(query), 400).0.len();
    assert_eq!(found("as SAVE"), 1);
    assert_eq!(found("blue  navy"), 1);
    assert_eq!(found("colour blue"), 0);
    assert_eq!(found("colour"), 2);
    assert_eq!(found(" "), 3);
    assert!(name_matches("Windows PowerShell", Some("power windows")));
    assert!(!name_matches("Windows PowerShell", Some("power mac")));
}

#[test]
fn one_listing_never_holds_more_than_its_share_of_text() {
    let nodes: Vec<Node> = (0..100)
        .map(|_| Node {
            value: Some("x".repeat(5_000)),
            ..node(Role::TextField, "", None, &[Action::SetText])
        })
        .collect();
    let (listed, truncated) = list(&nodes, None, 400);
    assert!(truncated);
    assert_eq!(listed.len(), 60);
}

#[test]
fn a_password_field_is_refused_before_anything_else_is_compared() {
    let expect = |role, name: &str| Expect {
        role,
        name: name.into(),
    };
    let save = node(Role::Button, "Save", None, &[Action::Press]);
    assert_eq!(save.check(&expect(Role::Button, "Save")), Ok(()));
    for other in [expect(Role::Button, "Delete"), expect(Role::Link, "Save")] {
        assert_eq!(
            save.check(&other).unwrap_err().code,
            ErrorCode::StaleElement
        );
    }
    let secret = Node {
        secure: true,
        ..save
    };
    for any in [expect(Role::Button, "Save"), expect(Role::Link, "Else")] {
        assert_eq!(secret.check(&any).unwrap_err().code, ErrorCode::SecureField);
    }
}

#[test]
fn snapshots_are_kept_per_process_and_never_found_from_another() {
    let mut snapshots = Snapshots::new();
    let first = snapshots.keep(1, "first");
    let others: Vec<String> = (0..9).map(|_| snapshots.keep(2, "other")).collect();
    assert_eq!(snapshots.find(&first, 1), Some(&"first"));
    assert_eq!(snapshots.find(&first, 2), None);
    let alive = |snapshots: &Snapshots<&str>| {
        others
            .iter()
            .filter(|id| snapshots.find(id, 2).is_some())
            .count()
    };
    assert_eq!(alive(&snapshots), 4);
    assert!(snapshots.find(&others[8], 2).is_some());
    snapshots.retain(|pid| pid == 1);
    assert_eq!(alive(&snapshots), 0);
    assert!(snapshots.find(&first, 1).is_some());
    let restarted: Snapshots<()> = Snapshots::new();
    assert!(restarted.find(&first, 1).is_none());
    assert_ne!(Ids::new('s').next(), Ids::new('s').next());
}

#[test]
fn a_field_is_compared_without_its_own_last_line_break() {
    assert!(holds("one\r\ntwo\r", "one\ntwo"));
    assert!(holds("", ""));
    assert!(holds("\r", ""));
    assert!(holds("Cafe\u{301}", "Café"));
    assert!(!holds("one\n\n", "one"));
    assert!(!holds("one", "one\n"));
    assert!(!holds("One", "one"));
}

/// A field that treats what is written in its own way.
struct Fake {
    text: String,
    takes: fn(&str, &str) -> String,
    writes: RefCell<Vec<String>>,
}

impl Field for Fake {
    fn read(&mut self) -> Result<String, HelperError> {
        Ok(self.text.clone())
    }
    fn write(&mut self, text: &str) -> Result<(), HelperError> {
        self.writes.borrow_mut().push(text.into());
        self.text = (self.takes)(&self.text, text);
        Ok(())
    }
    fn comes_to_hold(&mut self, text: &str) -> bool {
        holds(&self.text, text)
    }
}

#[test]
fn text_is_written_only_over_what_was_expected_and_put_back_when_it_does_not_take() {
    let run = |held: &str, takes: fn(&str, &str) -> String, expected: &str| {
        let mut field = Fake {
            text: held.into(),
            takes,
            writes: RefCell::default(),
        };
        let result = set_text(&mut field, &permit(&Stop::default()), expected, "new")
            .map_err(|error| error.code);
        (result, field.text, field.writes.into_inner().len())
    };
    let plain = |_: &str, text: &str| text.to_owned();
    assert_eq!(run("old", plain, "old"), (Ok(()), "new".into(), 1));
    let rich = |_: &str, text: &str| format!("{text}\r");
    assert_eq!(run("old\r", rich, "old"), (Ok(()), "new\r".into(), 1));
    for held in ["else", &"x".repeat(16_001)] {
        let (result, text, writes) = run(held, plain, "");
        assert_eq!((result, writes), (Err(ErrorCode::TextChanged), 0));
        assert_eq!(text, held);
    }
    let deaf = |held: &str, _: &str| held.to_owned();
    assert_eq!(
        run("old", deaf, "old"),
        (Err(ErrorCode::Unsupported), "old".into(), 1)
    );
    let shouting = |_: &str, text: &str| {
        if text == "new" {
            "NEW".into()
        } else {
            text.to_owned()
        }
    };
    assert_eq!(
        run("old", shouting, "old"),
        (Err(ErrorCode::Unsupported), "old".into(), 2)
    );
    let half = |_: &str, text: &str| text[..1].to_owned();
    assert_eq!(
        run("old", half, "old"),
        (Err(ErrorCode::OutcomeUnknown), "o".into(), 2)
    );
}

/// A field whose operation is stopped after `writes_left` more writes.
struct Stopped {
    field: Fake,
    stop: Stop,
    writes_left: usize,
}

impl Field for Stopped {
    fn read(&mut self) -> Result<String, HelperError> {
        self.field.read()
    }
    fn write(&mut self, text: &str) -> Result<(), HelperError> {
        self.writes_left -= 1;
        if self.writes_left == 0 {
            self.stop.now();
        }
        self.field.write(text)
    }
    fn comes_to_hold(&mut self, text: &str) -> bool {
        self.field.comes_to_hold(text)
    }
}

#[test]
fn a_stopped_operation_writes_nothing_more() {
    let half: fn(&str, &str) -> String = |_, text| text[..1].to_owned();
    let run = |writes_left: usize| {
        let stop = Stop::default();
        let permit = permit(&stop);
        if writes_left == 0 {
            stop.now();
        }
        let mut field = Stopped {
            field: Fake {
                text: "old".into(),
                takes: half,
                writes: RefCell::default(),
            },
            stop,
            writes_left: writes_left.max(1),
        };
        let error = set_text(&mut field, &permit, "old", "new").unwrap_err();
        (
            error.code,
            error.message,
            field.field.writes.into_inner().len(),
        )
    };
    let (code, message, writes) = run(0);
    assert_eq!((code, writes), (ErrorCode::InputFailed, 0));
    assert!(message.contains("before anything was done"), "{message}");
    // The first write had begun: the old text is not put back either, and the error says so.
    let (code, message, writes) = run(1);
    assert_eq!((code, writes), (ErrorCode::OutcomeUnknown, 1));
    assert!(message.contains("may hold part of it"), "{message}");
}

/// A field that went away, went silent or became a password field right before it was written.
struct Changed(ErrorCode);

impl Field for Changed {
    fn read(&mut self) -> Result<String, HelperError> {
        Ok("old".into())
    }
    fn write(&mut self, _: &str) -> Result<(), HelperError> {
        Err(HelperError::new(self.0, "It changed."))
    }
    fn comes_to_hold(&mut self, _: &str) -> bool {
        false
    }
}

#[test]
fn a_field_that_changed_before_it_was_written_is_reported_as_untouched() {
    for code in [
        ErrorCode::StaleElement,
        ErrorCode::CaptureFailed,
        ErrorCode::SecureField,
    ] {
        let error = set_text(&mut Changed(code), &permit(&Stop::default()), "old", "new");
        assert_eq!(error.unwrap_err().code, code);
    }
}

#[test]
fn in_a_browser_only_a_known_control_is_typed_into() {
    for (focus, elsewhere, in_browser) in [
        (Focus::Password, Typing::Secure, Typing::Secure),
        (Focus::Control, Typing::Allowed, Typing::Allowed),
        (Focus::Whole, Typing::Allowed, Typing::Moving),
        (Focus::Vague, Typing::Allowed, Typing::Unclear),
        (Focus::Unsaid, Typing::Unclear, Typing::Unclear),
        (Focus::Silent, Typing::Unclear, Typing::Unclear),
        (Focus::Unasked, Typing::Allowed, Typing::Unclear),
    ] {
        assert_eq!(typing(focus, false), elsewhere, "{focus:?} elsewhere");
        assert_eq!(typing(focus, true), in_browser, "{focus:?} in a browser");
    }
}

#[test]
fn a_field_that_does_not_say_whether_it_is_secret_is_not_taken_for_a_plain_one() {
    use Kind::{Area, Document, Other, TextField};
    use NativeField::{Plain, Unknown};
    for (kind, password, read_only, native, focus) in [
        (TextField, Some(true), None, Unknown, Focus::Password),
        (Document, Some(true), Some(true), Unknown, Focus::Password),
        (TextField, Some(false), None, Unknown, Focus::Control),
        (TextField, None, None, Unknown, Focus::Unsaid),
        (TextField, None, None, Plain, Focus::Control),
        (
            TextField,
            None,
            None,
            NativeField::Password,
            Focus::Password,
        ),
        (Other, None, None, Unknown, Focus::Control),
        (Area, None, None, Unknown, Focus::Whole),
        (Area, Some(false), None, Unknown, Focus::Whole),
        // Only a document that says it cannot be written is a page as a whole.
        (Document, Some(false), Some(true), Unknown, Focus::Whole),
        (Document, None, Some(true), Unknown, Focus::Whole),
        (Document, Some(false), Some(false), Unknown, Focus::Vague),
        (Document, Some(false), None, Unknown, Focus::Vague),
        (Document, None, None, Unknown, Focus::Vague),
        (Document, None, None, Plain, Focus::Control),
    ] {
        assert_eq!(
            focus_of(kind, password, read_only, native),
            focus,
            "{kind:?} {password:?} {read_only:?} {native:?}"
        );
    }
}

#[test]
fn windows_own_text_fields_are_known_by_class_and_style() {
    for class in [
        "Edit",
        "RichEdit20W",
        "RICHEDIT50W",
        "WindowsForms10.EDIT.app.0.141b42a_r6_ad1",
    ] {
        assert_eq!(native_field(class, false), NativeField::Plain, "{class}");
        assert_eq!(native_field(class, true), NativeField::Password, "{class}");
    }
    assert_eq!(native_field("TPasswordEdit", true), NativeField::Password);
    // Its name alone does not say that the rest of it works like Windows' own.
    for class in ["TEdit", "MyEditor", "Chrome_WidgetWin_1", ""] {
        assert_eq!(native_field(class, false), NativeField::Unknown, "{class}");
    }
    assert_eq!(native_field("Button", true), NativeField::Unknown);
}

#[test]
fn a_tab_is_typed_only_where_it_stays_in_the_text() {
    use Kind::{Document, Other, TextField};
    assert!(takes_tab(false, TextField, None, true));
    assert!(takes_tab(false, Document, Some(false), false));
    assert!(!takes_tab(false, TextField, Some(false), false));
    assert!(!takes_tab(false, Document, Some(true), false));
    assert!(!takes_tab(false, Document, None, false));
    assert!(!takes_tab(false, Other, None, false));
    assert!(!takes_tab(true, Document, Some(false), false));
    assert!(!takes_tab(true, TextField, None, true));
}

#[test]
fn only_scrolling_soon_after_a_full_wait_is_not_made_to_wait_again() {
    let soon = Duration::from_millis(1_999);
    assert!(may_skip_wait(Need::Scroll, Typing::Moving, soon, true));
    assert!(!may_skip_wait(Need::Scroll, Typing::Moving, soon, false));
    let late = Duration::from_secs(2);
    assert!(!may_skip_wait(Need::Scroll, Typing::Moving, late, true));
    for need in [Need::Move, Need::Write, Need::WriteTab] {
        assert!(!may_skip_wait(need, Typing::Moving, soon, true), "{need:?}");
    }
    for typing in [Typing::Secure, Typing::Unclear, Typing::Allowed] {
        assert!(!may_skip_wait(Need::Scroll, typing, soon, true));
    }
}

#[test]
fn an_action_that_was_sent_is_never_reported_as_not_done() {
    const TIMEOUT: u32 = 0x8013_1505;
    const E_FAIL: u32 = 0x8000_4005;
    for (code, begun, answer) in [
        (E_ABORT, false, ErrorCode::InputFailed),
        (E_ABORT, true, ErrorCode::OutcomeUnknown),
        (UIA_E_ELEMENTNOTAVAILABLE, false, ErrorCode::StaleElement),
        (UIA_E_ELEMENTNOTAVAILABLE, true, ErrorCode::OutcomeUnknown),
        (0, false, ErrorCode::Unsupported),
        (E_NOTIMPL, true, ErrorCode::Unsupported),
        (UIA_E_NOTSUPPORTED, true, ErrorCode::Unsupported),
        (UIA_E_INVALIDOPERATION, true, ErrorCode::Unsupported),
        (UIA_E_ELEMENTNOTENABLED, true, ErrorCode::Unsupported),
        (TIMEOUT, false, ErrorCode::InputFailed),
        (TIMEOUT, true, ErrorCode::OutcomeUnknown),
        (E_FAIL, false, ErrorCode::InputFailed),
        (E_FAIL, true, ErrorCode::OutcomeUnknown),
    ] {
        assert_eq!(action_error(code, begun).code, answer, "{code:x} {begun}");
    }
}

#[test]
fn giving_up_says_whether_the_action_had_been_sent() {
    let stop = Stop::default();
    let waiting = permit(&stop);
    assert_eq!(gave_up(&waiting).code, ErrorCode::InputFailed);
    assert!(!waiting.begin(), "nothing begins afterwards");
    let sent = permit(&stop);
    assert!(sent.begin());
    assert_eq!(gave_up(&sent).code, ErrorCode::OutcomeUnknown);
}

#[test]
fn after_the_window_came_forward_no_error_says_nothing_was_done() {
    let whole = permit(&Stop::default());
    assert!(whole.begin(), "the window comes forward");
    // What the steps after it answer when no menu was opened and no item chosen.
    let choosing = whole.step();
    for error in [
        action_error(0x8000_4005, false),
        stopped(),
        gave_up(&choosing),
    ] {
        let told = only_in_front(error);
        assert_eq!(told.code, ErrorCode::InputFailed);
        assert!(told.message.contains("may be in front now"));
        assert!(!told.message.contains("anything was done"));
        assert!(!told.message.contains("Nothing was done"));
    }
    let opened = whole.step();
    assert!(opened.begin());
    for error in [gave_up(&opened), not_found("No such item.")] {
        assert_eq!(only_in_front(error.clone()), error);
    }
}

#[test]
fn an_app_that_did_not_answer_has_not_lost_the_element() {
    for code in [0x8013_1505, 0x8001_011f, 0x8007_05b4, 0x8007_0102] {
        let error = unread_element(code);
        assert_eq!(error.code, ErrorCode::CaptureFailed, "{code:x}");
    }
    // Not available, and an app that is gone.
    for code in [0x8004_0201, 0x8007_06ba, 0x8000_4005] {
        let error = unread_element(code);
        assert_eq!(error.code, ErrorCode::StaleElement, "{code:x}");
    }
}

#[test]
fn a_start_that_got_no_answer_is_told_from_one_that_was_refused() {
    // Calls to another program that failed, a DDE conversation, and two kinds of time-out.
    for code in [
        0x8001_0108,
        0x8001_010a,
        0x8007_06ba,
        0x8007_06be,
        0x8007_0484,
        0x8007_05b4,
        0x8007_0102,
    ] {
        assert!(no_answer(code), "{code:x}");
    }
    // Not found, access denied, cancelled, no association.
    for code in [
        0x8007_0002,
        0x8007_0005,
        0x8007_04c7,
        0x8007_0483,
        0x8000_4005,
    ] {
        assert!(!no_answer(code), "{code:x}");
    }
}

#[test]
fn an_entry_with_arguments_does_not_say_which_program_it_is() {
    let program = || Some("notepad.exe".to_owned());
    assert_eq!(told("notepad.exe", false, true), (program(), program()));
    assert_eq!(told("notepad.exe", false, false), (None, program()));
    for owns_windows in [true, false] {
        assert_eq!(told("notepad.exe", true, owns_windows), (None, None));
    }
}

#[test]
fn a_password_refusal_says_nothing_about_the_field() {
    let line = answer_line(7, &Err(secure_field()));
    let expected = r#"{"id":7,"ok":false,"error":{"code":"secure_field","message":"That is a password field, which is never read, focused or filled."}}"#;
    assert_eq!(line, expected);
}

#[test]
fn a_password_field_never_hides_what_happened_to_the_text() {
    for code in [ErrorCode::PermissionDenied, ErrorCode::Unsupported] {
        assert!(password_explains(code));
    }
    for code in [
        ErrorCode::OutcomeUnknown,
        ErrorCode::InputFailed,
        ErrorCode::TextChanged,
    ] {
        assert!(!password_explains(code));
    }
}

#[test]
fn what_can_move_the_keyboard_is_known() {
    use Modifier::{Alt, Control, Meta, Shift};
    for held in [&[][..], &[Shift]] {
        assert_eq!(key_does("return", held), Key::Types("\n"));
        assert_eq!(key_does("tab", held), Key::Types("\t"));
        assert_eq!(key_does("space", held), Key::Space);
        assert_eq!(key_does(" ", held), Key::Space);
        for key in ["escape", "f6", "shift"] {
            assert_eq!(key_does(key, held), Key::Moves, "{key}");
        }
        for key in [
            "a",
            "1",
            ".",
            "backspace",
            "delete",
            "up",
            "down",
            "left",
            "right",
            "home",
            "end",
            "pageup",
            "pagedown",
        ] {
            assert_eq!(key_does(key, held), Key::Edits, "{key}");
        }
    }
    for held in [Control, Alt, Meta] {
        for key in ["l", "home", "left", "tab", "space"] {
            assert_eq!(key_does(key, &[held]), Key::Moves, "{key}");
        }
        assert_eq!(key_does("return", &[held]), Key::Types("\n"));
    }
    assert!(!moves_keyboard(&Request::Apps));
    assert!(!moves_keyboard(&Request::Hands(HandsRequest::Displays)));
    assert!(moves_keyboard(&Request::Hands(HandsRequest::LaunchApp {
        launch_id: "a".into()
    })));
}

/// A key that a page as a whole may get.
fn only_moves(event: &InputEvent) -> bool {
    matches!(key_need(event), Need::Move | Need::Scroll)
}

fn press(key: &str, modifiers: &[Modifier]) -> InputEvent {
    InputEvent::Key {
        key: key.into(),
        modifiers: modifiers.to_vec(),
        action: KeyAction::Press,
    }
}

#[test]
fn keys_that_only_move_around_are_known() {
    use Modifier::{Control, Shift};
    for key in [
        "pageup", "pagedown", "home", "end", "up", "down", "left", "right",
    ] {
        assert_eq!(key_need(&press(key, &[])), Need::Scroll, "{key}");
    }
    for key in ["escape", "tab"] {
        assert_eq!(key_need(&press(key, &[])), Need::Move, "{key}");
    }
    for key in ["l", "t", "f", "tab"] {
        assert_eq!(key_need(&press(key, &[Control])), Need::Move, "{key}");
        assert!(only_moves(&press(key, &[Control])), "control {key}");
        assert!(only_moves(&press(key, &[Control, Control])), "twice {key}");
    }
    assert!(only_moves(&press("tab", &[Shift])));
    assert!(only_moves(&press("tab", &[Control, Shift])));
    assert!(only_moves(&press("tab", &[Shift, Control])));
}

#[test]
fn keys_that_could_enter_or_submit_something_do_not_count_as_moving() {
    use Modifier::{Alt, Control, Meta, Shift};
    let every_set: Vec<Vec<Modifier>> = (0..16)
        .map(|bits| {
            [Shift, Control, Alt, Meta]
                .into_iter()
                .enumerate()
                .filter(|(at, _)| bits & (1 << at) != 0)
                .map(|(_, modifier)| modifier)
                .collect()
        })
        .collect();
    // Never, whatever is held with them.
    for key in [
        "return",
        "space",
        " ",
        "delete",
        "backspace",
        "v",
        "x",
        "V",
        "X",
        "a",
        "c",
        "s",
        "p",
        "z",
        "1",
        ".",
        "L",
        "W",
        "shift",
        "control",
        "alt",
        "meta",
        // These can lose what was typed into a page.
        "w",
        "r",
        "f5",
        "f1",
        "f4",
        "f6",
        "f12",
    ] {
        for modifiers in &every_set {
            assert!(!only_moves(&press(key, modifiers)), "{modifiers:?} {key}");
        }
    }
    // Everything the list does not name: 10 keys alone, 4 with control, and 2 more ways to go
    // back with tab.
    let known = NAMED_KEYS.iter().map(|(name, _)| (*name).to_owned());
    let printable = (' '..='~').map(String::from);
    let passing = known
        .chain(printable)
        .flat_map(|key| every_set.iter().map(move |set| press(&key, set)))
        .filter(only_moves)
        .count();
    assert_eq!(passing, 16);
    // Text never does, and neither does a key that would stay down.
    for text in ["", "a", "\t"] {
        assert!(!only_moves(&InputEvent::Text { text: text.into() }));
    }
    for (key, modifiers) in [("pagedown", vec![]), ("l", vec![Control])] {
        assert!(!only_moves(&InputEvent::Key {
            key: key.into(),
            modifiers,
            action: KeyAction::Down,
        }));
    }
}

#[test]
fn only_three_exact_shortcuts_count_as_closing() {
    use Modifier::{Alt, Control, Meta, Shift};
    let closing = [
        press("f4", &[Alt]),
        press("w", &[Control]),
        press("f4", &[Control]),
    ];
    for event in &closing {
        assert!(only_closes(event), "{event:?}");
        // The rest of the way they stay keys that may write.
        assert_eq!(key_need(event), Need::Write, "{event:?}");
    }
    for (key, modifiers) in [
        ("w", vec![Control, Shift]),
        ("w", vec![Shift, Control]),
        ("w", vec![Control, Alt]),
        ("w", vec![Control, Meta]),
        ("w", vec![Alt]),
        ("w", vec![Meta]),
        ("w", vec![]),
        ("W", vec![Control]),
        ("f4", vec![]),
        ("f4", vec![Alt, Shift]),
        ("f4", vec![Control, Alt]),
        ("f4", vec![Meta]),
        ("q", vec![Control]),
        ("space", vec![Alt]),
        ("return", vec![Control]),
    ] {
        assert!(!only_closes(&press(key, &modifiers)), "{modifiers:?} {key}");
    }
    // Of every key with every set of modifiers there are no others.
    let sets = (0..16).map(|set: u8| {
        [Shift, Control, Alt, Meta]
            .into_iter()
            .enumerate()
            .filter(|(at, _)| set & (1 << at) != 0)
            .map(|(_, held)| held)
            .collect::<Vec<_>>()
    });
    let keys: Vec<String> = (NAMED_KEYS.iter().map(|(name, _)| (*name).to_owned()))
        .chain((' '..='~').map(String::from))
        .collect();
    let count = sets
        .flat_map(|set| keys.iter().map(move |key| press(key, &set)))
        .filter(only_closes)
        .count();
    assert_eq!(count, closing.len());
    // One that stays down, or is let go.
    for action in [KeyAction::Down, KeyAction::Up] {
        assert!(!only_closes(&InputEvent::Key {
            key: "w".into(),
            modifiers: vec![Control],
            action,
        }));
    }
}

/// A request holds one key or one text, so text after a closing shortcut is a request of its own,
/// with the full check.
#[test]
fn text_never_counts_as_closing() {
    for text in ["w", "\u{17}", "f4", ""] {
        assert!(!only_closes(&InputEvent::Text { text: text.into() }));
    }
}

#[test]
fn a_closing_shortcut_waits_unless_the_page_surely_has_no_password_field() {
    let may = |native, first, page| may_close_now(native, || (first, ()), |()| page);
    for native in [None, Some(NativeField::Plain), Some(NativeField::Unknown)] {
        assert!(may(native, Typing::Moving, Typing::Allowed), "{native:?}");
    }
    // The page may have a password field, or it turned out to have the keyboard.
    for page in [Typing::Unclear, Typing::Secure, Typing::Moving] {
        assert!(!may(None, Typing::Moving, page), "{page:?}");
    }
    // A password field that has the keyboard, and what cannot be told, go to the full check.
    for first in [Typing::Secure, Typing::Unclear, Typing::Allowed] {
        let searched = |()| -> Typing { panic!("{first:?} was searched") };
        assert!(!may_close_now(None, || (first, ()), searched), "{first:?}");
    }
}

#[test]
fn a_closing_shortcut_waits_at_a_password_field_of_windows_whatever_the_page_says() {
    let looked = || -> (Typing, ()) { panic!("the page was asked") };
    let native = Some(NativeField::Password);
    assert!(!may_close_now(native, looked, |()| Typing::Allowed));
}

#[test]
fn a_text_field_that_does_not_say_whether_it_is_secret_offers_no_focus() {
    assert!(offers_focus(true, true, Some(false)));
    assert!(offers_focus(true, false, None));
    assert!(!offers_focus(true, true, None));
    for password in [None, Some(false)] {
        assert!(!offers_focus(false, false, password));
        assert!(!offers_focus(false, true, password));
    }
}

#[test]
fn menu_items_are_found_with_and_without_the_dots_at_the_end() {
    let names = ["New", "Open", "Print…", "Page", "Page..."].map(String::from);
    assert_eq!(menu_item(&names, "Open..."), Some(1));
    assert_eq!(menu_item(&names, "print"), Some(2));
    assert_eq!(menu_item(&names, "Page"), Some(3));
    assert_eq!(menu_item(&names, "Page…"), Some(4));
    // Two that differ in case and dots alone.
    assert_eq!(
        menu_item(&["PAGE", "Page..."].map(String::from), "page…."),
        None
    );
    assert_eq!(menu_item(&names, "Open Recent"), None);
}

#[test]
fn menu_names_ignore_dots_ampersands_and_shortcuts() {
    let names: Vec<String> = [
        "&File",
        "Save &As…\tCtrl+Shift+S",
        "save",
        "Save",
        "Zoom",
        "ZOOM",
    ]
    .map(Into::into)
    .into();
    assert_eq!(menu_item(&names, "File"), Some(0));
    assert_eq!(menu_item(&names, "Save As..."), Some(1));
    assert_eq!(menu_item(&names, "save as…"), Some(1));
    assert_eq!(menu_item(&names, "Save"), Some(3));
    assert_eq!(menu_item(&names, "zoom"), None);
    assert_eq!(menu_item(&names, "Print"), None);
}

#[test]
fn only_whole_web_addresses_are_opened() {
    assert!(is_web_address("HTTPS://example.com"));
    for address in [
        "https://",
        "ms-settings:",
        "file:///C:/a",
        "http://a b",
        "https:/a",
        "https://example.com/\"--flag",
    ] {
        assert!(!is_web_address(address), "{address}");
    }
}

#[test]
fn a_shortcut_is_known_by_the_program_it_starts() {
    let program = |target: &str| program_of(target);
    assert_eq!(
        program("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\PowerShell.exe").as_deref(),
        Some("powershell.exe")
    );
    assert_eq!(program("C:\\tools\\Run.bat").as_deref(), Some("run.bat"));
    assert_eq!(
        program("C:\\Windows\\system32\\services.msc").as_deref(),
        Some("services.msc")
    );
    assert_eq!(program("C:\\Windows\\Installer\\{1}\\wordicon.exe"), None);
    assert_eq!(program("C:\\App\\Read Me.txt"), None);
    assert_eq!(program("https://example.com/"), None);
}

#[test]
fn a_packaged_app_is_known_by_its_manifest() {
    let manifest = r#"<Package><Applications>
        <Application Id="App" Executable="Notepad\Notepad.exe"
            EntryPoint="Windows.FullTrustApplication"><uap:VisualElements/></Application>
        <Application Id='Calc' Executable='CalculatorApp.exe' EntryPoint='Calc.App'/>
        <Application Id="Page" uap10:HostId="Browser"/>
        </Applications></Package>"#;
    let known = |program: &str, owns_windows| {
        Some(PackagedProgram {
            program: program.into(),
            owns_windows,
        })
    };
    assert_eq!(
        packaged_program(manifest, "App"),
        known("notepad.exe", true)
    );
    assert_eq!(
        packaged_program(manifest, "Calc"),
        known("calculatorapp.exe", false)
    );
    assert_eq!(packaged_program(manifest, "Page"), None);
    assert_eq!(packaged_program(manifest, "Other"), None);
}

#[test]
fn displays_are_named_by_their_number() {
    assert_eq!(display_id(r"\\.\DISPLAY1"), "d1");
    assert_eq!(display_id(r"\\.\DISPLAY12"), "d12");
}

#[test]
fn a_menu_is_asked_for_in_a_text_field_only_when_it_is_known_to_hold_no_password() {
    for role in [Role::TextField, Role::TextArea, Role::ComboBox] {
        // Without `Focus`: the field does not say whether it holds a password.
        assert!(!offers_menu(&node(role, "", None, &[])), "{role:?}");
        assert!(offers_menu(&node(role, "", None, &[Action::Focus])));
        let mut secure = node(role, "", None, &[Action::Focus]);
        secure.secure = true;
        assert!(!offers_menu(&secure));
    }
    let mut row = node(Role::Row, "", None, &[]);
    assert!(offers_menu(&row));
    row.enabled = false;
    assert!(!offers_menu(&row));
}

#[test]
fn input_and_actions_may_take_as_long_as_the_app_waits_for_them() {
    let of = |line: &str| match crate::protocol::parse_line(line) {
        crate::protocol::Parsed::Request { request, .. } => limit(&request),
        other => panic!("{other:?}"),
    };
    let click = r#"{"id":1,"op":"input","event":{"type":"move","x":1,"y":1}}"#;
    assert_eq!(of(click), crate::permit::LONG_LIMIT);
    assert_eq!(of(r#"{"id":1,"op":"installedApps"}"#), LIMIT);
    assert!(LIMIT < Duration::from_secs(10));
    assert!(crate::permit::LONG_LIMIT < Duration::from_secs(15));
}

#[test]
fn a_write_that_was_stopped_is_not_blamed_on_the_field() {
    let stop = Stop::default();
    let permit = permit(&stop);
    let mut field = Stopped {
        field: Fake {
            text: "old".into(),
            takes: |held, _| held.to_owned(),
            writes: RefCell::default(),
        },
        stop,
        writes_left: 1,
    };
    let error = set_text(&mut field, &permit, "old", "new").unwrap_err();
    assert_eq!(error.code, ErrorCode::InputFailed);
    assert_eq!(field.field.writes.borrow().len(), 1);
    assert!(
        !error.message.contains("before anything"),
        "the write had been made: {}",
        error.message
    );
}

/// A field whose app never answers a write, which may arrive later.
struct Unanswered {
    field: Fake,
}

impl Field for Unanswered {
    fn read(&mut self) -> Result<String, HelperError> {
        self.field.read()
    }
    fn write(&mut self, text: &str) -> Result<(), HelperError> {
        self.field.write(text)?;
        Err(outcome_unknown("No answer."))
    }
    fn comes_to_hold(&mut self, text: &str) -> bool {
        self.field.comes_to_hold(text)
    }
}

#[test]
fn a_write_without_an_answer_counts_only_when_the_text_is_there() {
    let run = |takes: fn(&str, &str) -> String| {
        let mut field = Unanswered {
            field: Fake {
                text: "old".into(),
                takes,
                writes: RefCell::default(),
            },
        };
        let result = set_text(&mut field, &permit(&Stop::default()), "old", "new")
            .map_err(|error| error.code);
        (result, field.field.writes.into_inner().len())
    };
    assert_eq!(run(|_, text| text.to_owned()), (Ok(()), 1));
    // It still holds the old text, but the new one may be on its way: nothing is put back.
    assert_eq!(
        run(|held, _| held.to_owned()),
        (Err(ErrorCode::OutcomeUnknown), 1)
    );
}

#[test]
fn a_line_outside_a_page_gets_its_share_of_the_time() {
    let left = Duration::from_secs(12);
    assert_eq!(line_pause(left, 1), Some(LONGEST_PAUSE));
    assert!(line_pause(left, 5_000).unwrap() < Duration::from_millis(2));
    assert_eq!(line_pause(CHECK_LIMIT / 2, 1), None);
}

#[test]
fn a_page_without_a_password_field_takes_text_only_while_it_keeps_the_keyboard() {
    assert_eq!(typing_in_page(Typing::Moving, true), Typing::Allowed);
    assert_eq!(typing_in_page(Typing::Moving, false), Typing::Unclear);
    for clear in [Typing::Allowed, Typing::Secure, Typing::Unclear] {
        assert_eq!(typing_in_page(clear, false), clear);
        assert_eq!(typing_in_page(clear, true), clear);
    }
}

#[test]
fn space_presses_only_what_can_be_pressed() {
    for role in [
        Role::Button,
        Role::Link,
        Role::Checkbox,
        Role::Radio,
        Role::MenuItem,
        Role::Tab,
    ] {
        assert!(takes_press(role), "{role:?}");
    }
    // A cell of a spreadsheet, a page, a window, a pane and a field take a text as a whole.
    for role in [
        Role::Cell,
        Role::Row,
        Role::ListItem,
        Role::WebArea,
        Role::Window,
        Role::Group,
        Role::TextField,
        Role::TextArea,
        Role::ComboBox,
    ] {
        assert!(!takes_press(role), "{role:?}");
    }
}

#[test]
fn every_answer_goes_out_before_the_app_stops_waiting() {
    let asked = |line: &str| match crate::protocol::parse_line(line) {
        crate::protocol::Parsed::Request { request, .. } => request,
        other => panic!("{other:?}"),
    };
    let key = |action| {
        asked(&format!(
            r#"{{"id":1,"op":"input","event":{{"type":"key","key":"a","modifiers":[],"action":"{action}"}}}}"#
        ))
    };
    let app = r#""pid":1,"appId":"a""#;
    // With the app's own waits: `DEFAULT_TIMEOUT_MS`, `ACT_TIMEOUT_MS` and `ADDRESS_TIMEOUT_MS`.
    for (request, waits, kind) in [
        (key("press"), 15, Late::Permitted),
        (key("up"), 15, Late::GoesOn),
        (asked(r#"{"id":1,"op":"frontmost"}"#), 10, Late::Asks),
        (
            asked(&format!(r#"{{"id":1,"op":"pageAddress",{app}}}"#)),
            5,
            Late::Asks,
        ),
        (
            asked(&format!(r#"{{"id":1,"op":"assist",{app},"on":true}}"#)),
            10,
            Late::GoesOn,
        ),
        (
            asked(&format!(
                r#"{{"id":1,"op":"act",{app},"snapshot":"s","ref":"e1","action":"press","expect":{{"role":"button","name":"a"}}}}"#
            )),
            15,
            Late::Checks,
        ),
        (
            asked(&format!(
                r#"{{"id":1,"op":"setText",{app},"snapshot":"s","ref":"e1","expected":"","text":"a","expect":{{"role":"text_area","name":"a"}}}}"#
            )),
            15,
            Late::Checks,
        ),
    ] {
        assert!(
            answer_limit(&request) < Duration::from_secs(waits),
            "{request:?}"
        );
        assert_eq!(when_late(&request), kind, "{request:?}");
    }
}

#[test]
fn a_late_answer_says_what_may_have_been_done() {
    let stop = crate::permit::Stop::default();
    let permit = || stop.permit(std::time::Instant::now(), Duration::from_secs(60));
    let (waiting, sent, checking) = (permit(), permit(), permit());
    assert!(sent.begin());
    // An element may have been given the keyboard by then.
    assert_eq!(late(Late::Checks, &checking), silent_checks());
    assert!(!checking.begin());
    assert_eq!(late(Late::Checks, &sent).code, ErrorCode::OutcomeUnknown);
    assert_eq!(late(Late::Asks, &sent).code, ErrorCode::CaptureFailed);
    assert_eq!(late(Late::Permitted, &waiting).code, ErrorCode::InputFailed);
    // What is still running may do nothing more once that was said.
    assert!(!waiting.begin());
    assert_eq!(late(Late::Permitted, &sent).code, ErrorCode::OutcomeUnknown);
    assert_eq!(
        late(Late::GoesOn, &permit()).code,
        ErrorCode::OutcomeUnknown
    );
}
