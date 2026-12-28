//! The `hands` section of the shared fixtures, against what this helper reads and prints.

use serde_json::{Value, from_value, json};

use super::tests::fixtures;
use super::*;
use crate::decide::{self, Node};
use crate::details;
use crate::hands::{
    ActResult, Action, AddressResult, AssistResult, Bounds, Display, DisplaysResult, Element,
    Expect, HandsRequest, InstalledApp, InstalledAppsResult, OpenResult, Role, Snapshot, Target,
    WindowEntry, WindowsResult,
};

fn hands(section: &str) -> Vec<Value> {
    fixtures()["hands"][section].as_array().unwrap().clone()
}

fn request(value: &Value) -> Request {
    match parse_line(&value.to_string()) {
        Parsed::Request { id, request } => {
            assert_eq!(Some(id), value["id"].as_i64());
            request
        }
        other => panic!("{value} did not parse: {other:?}"),
    }
}

#[test]
fn every_hands_request_parses() {
    let requests = hands("requests");
    assert!(!requests.is_empty());
    let mut seen: Vec<String> = Vec::new();
    for value in &requests {
        let op = value["op"].as_str().unwrap();
        match request(value) {
            Request::Hands(_) => seen.push(op.to_owned()),
            Request::Capture { display_id, .. } => assert_eq!(
                display_id.as_deref(),
                value["displayId"].as_str(),
                "{op} keeps its display"
            ),
            Request::Hello => {}
            other => panic!("{op} was read as {other:?}"),
        }
    }
    seen.sort_unstable();
    seen.dedup();
    assert_eq!(
        seen.len(),
        13,
        "all operations are in the fixtures: {seen:?}"
    );
}

#[test]
fn hands_requests_keep_every_field() {
    let target = Target {
        pid: 42,
        app_id: "notepad.exe".into(),
        snapshot: "k7f2-s1".into(),
        reference: "e3".into(),
    };
    let expect = Expect {
        role: Role::TextArea,
        name: "Body".into(),
    };
    let on_element = |extra: Value| {
        let mut value = json!({"id": 1, "pid": 42, "appId": "notepad.exe",
            "snapshot": "k7f2-s1", "ref": "e3"});
        value
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        request(&value)
    };
    assert_eq!(
        on_element(json!({"op": "element"})),
        Request::Hands(HandsRequest::Element {
            target: target.clone()
        })
    );
    assert_eq!(
        on_element(json!({"op": "act", "action": "scroll_into_view",
            "expect": {"role": "text_area", "name": "Body"}})),
        Request::Hands(HandsRequest::Act {
            target: target.clone(),
            expect: expect.clone(),
            action: Action::ScrollIntoView
        })
    );
    assert_eq!(
        on_element(json!({"op": "setText", "expected": "", "text": "Navy",
            "expect": {"role": "text_area", "name": "Body"}})),
        Request::Hands(HandsRequest::SetText {
            target,
            expect,
            expected: String::new(),
            text: "Navy".into()
        })
    );
}

#[test]
fn a_page_address_keeps_the_window_it_is_for() {
    let asked = |extra: Value| {
        let mut value = json!({"id": 1, "op": "pageAddress", "pid": 77, "appId": "chrome.exe"});
        value
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        parse_line(&value.to_string())
    };
    for (extra, window_id) in [
        (json!({}), None),
        (json!({"windowId": "k7f2-w9"}), Some("k7f2-w9".to_owned())),
    ] {
        match asked(extra) {
            Parsed::Request { request, .. } => assert_eq!(
                request,
                Request::Hands(HandsRequest::PageAddress {
                    pid: 77,
                    app_id: "chrome.exe".into(),
                    window_id,
                })
            ),
            other => panic!("not read: {other:?}"),
        }
    }
    // A window that cannot be read is never taken for "no window named".
    for id in [json!(""), json!(9), json!("w".repeat(65))] {
        let answer = asked(json!({ "windowId": id }));
        assert!(matches!(answer, Parsed::Invalid { .. }), "{answer:?}");
    }
}

#[test]
fn rejected_hands_requests_are_invalid_and_never_repeated() {
    let rejected = hands("rejected");
    assert!(!rejected.is_empty());
    for value in &rejected {
        match parse_line(&value.to_string()) {
            Parsed::Invalid { id, .. } => assert_eq!(Some(id), value["id"].as_i64()),
            other => panic!("{value} was accepted: {other:?}"),
        }
    }
    let element = json!({"id": 1, "pid": 5, "appId": "a.exe", "snapshot": "s", "ref": "e1",
        "expect": {"role": "button", "name": "private"}});
    for extra in [
        json!({"op": "act", "action": "private"}),
        json!({"op": "act", "action": "press", "expect": {"role": "private", "name": ""}}),
        json!({"op": "setText", "expected": "private", "text": {"private": 1}}),
        json!({"op": "setText", "expected": "private", "text": "private".repeat(4000)}),
        json!({"op": "menu", "path": ["private", 3]}),
        json!({"op": "openTarget", "target": ["private"]}),
        json!({"op": "launchApp", "launchId": {"private": true}}),
        json!({"op": "elements", "max": "private"}),
    ] {
        let mut value = element.clone();
        value
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        match parse_line(&value.to_string()) {
            Parsed::Invalid { message, .. } => assert!(!message.contains("private"), "{message}"),
            other => panic!("accepted: {other:?}"),
        }
    }
}

fn bounds(x: i32, y: i32, width: i32, height: i32) -> Bounds {
    Bounds {
        x,
        y,
        width,
        height,
    }
}

fn node(role: Role, name: &str, place: Bounds, actions: &[Action]) -> Node {
    Node {
        parent: None,
        role,
        name: name.into(),
        bounds: place,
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

fn app(id: &str, name: &str, pid: u32) -> App {
    App {
        id: id.into(),
        name: name.into(),
        executable: None,
        pid,
    }
}

/// The schema of `HostElement` in packages/contracts/src/hostHands.ts, as far as the rejected
/// answers go.
fn fits(element: &Value, listed: bool) -> bool {
    let whole = |value: &Value| value.is_i64() || value.is_u64();
    let value = &element["value"];
    let shown = value.as_str().map(|value| value.encode_utf16().count());
    let secure = element["secure"] == true;
    let has = |key: &str| element.get(key).is_some();
    from_value::<Role>(element["role"].clone()).is_ok()
        && ["x", "y", "width", "height"]
            .iter()
            .all(|key| whole(&element["bounds"][key]))
        && element
            .as_object()
            .unwrap()
            .values()
            .all(|value| !value.is_null())
        && (!has("value") || value.is_string())
        && (!secure || !has("value") && !has("valueLength") && element["actions"] == json!([]))
        && element["valueLength"]
            .as_u64()
            .is_none_or(|full| shown.is_some_and(|shown| full > shown as u64))
        && (!listed || shown.unwrap_or(0) <= 1_000)
        && (!has("accessKey")
            || element["accessKey"]
                .as_str()
                .is_some_and(|key| details::access_key(key).as_deref() == Some(key)))
        && (!has("linkScheme")
            || element["linkScheme"].as_str().is_some_and(|scheme| {
                details::scheme_of(&format!("{scheme}:")).as_deref() == Some(scheme)
            }))
}

/// Every element an answer carries, and whether it is part of a listing.
fn elements_of(answer: &Value) -> Vec<(Value, bool)> {
    let result = &answer["result"];
    match answer["op"].as_str().unwrap() {
        "elements" => result["elements"]
            .as_array()
            .unwrap()
            .iter()
            .map(|element| (element.clone(), true))
            .collect(),
        "act" if result["element"].is_null() => Vec::new(),
        "act" => vec![(result["element"].clone(), false)],
        "element" | "setText" => vec![(result.clone(), false)],
        _ => Vec::new(),
    }
}

#[test]
fn hands_answers_are_the_fixtures_value_for_value() {
    let save = node(
        Role::Button,
        "Save",
        bounds(900, 40, 80, 24),
        &[Action::Press],
    );
    let in_window = |node: &Node, reference: &str| Element {
        parent: Some("e1".into()),
        ..node.alone(reference)
    };
    let snapshot = |id: &str, title: Option<&str>, address: Option<&str>, elements, truncated| {
        result(Snapshot {
            snapshot: id.into(),
            title: title.map(Into::into),
            address: address.map(Into::into),
            elements,
            truncated,
            menu_mode: None,
        })
    };
    let address = |address: Option<&str>| {
        result(AddressResult {
            address: address.map(Into::into),
        })
    };
    let password = Node {
        secure: true,
        value: Some("never shown".into()),
        ..node(
            Role::TextField,
            "Password",
            bounds(0, 0, 0, 0),
            &[Action::Focus, Action::SetText],
        )
    };
    let body = Node {
        value: Some("The first part".into()),
        ..node(
            Role::TextArea,
            "Body",
            bounds(0, 0, 1, 1),
            &[Action::Focus, Action::SetText],
        )
    };
    let answers = hands("answers");
    // The elements of the first listing are rebuilt from the fixture's own places and names.
    let listed: Vec<Element> = answers[1]["result"]["elements"]
        .as_array()
        .unwrap()
        .iter()
        .map(|theirs| {
            let place = |key: &str| theirs["bounds"][key].as_i64().unwrap() as i32;
            let place = bounds(place("x"), place("y"), place("width"), place("height"));
            let ours = if theirs["secure"] == true {
                Node {
                    bounds: place,
                    name: theirs["name"].as_str().unwrap().into(),
                    ..password.clone()
                }
            } else {
                Node {
                    enabled: theirs["enabled"] == true,
                    focused: theirs["focused"] == true,
                    checked: theirs["checked"].as_bool(),
                    selected: theirs["selected"].as_bool(),
                    expanded: theirs["expanded"].as_bool(),
                    value: theirs["value"].as_str().map(Into::into),
                    ..node(
                        from_value(theirs["role"].clone()).unwrap(),
                        theirs["name"].as_str().unwrap(),
                        place,
                        &from_value::<Vec<Action>>(theirs["actions"].clone()).unwrap(),
                    )
                }
            };
            Element {
                parent: theirs["parent"].as_str().map(Into::into),
                ..ours.alone(theirs["ref"].as_str().unwrap())
            }
        })
        .collect();
    let screen = Rect {
        x: -1920,
        y: -100,
        width: 1920,
        height: 1080,
    };
    let ours: Vec<Value> = [
        result(HelloResult {
            protocol: 1,
            os: "mac",
            version: "1.1.0",
            semantic: None,
            hands: Some(true),
        }),
        snapshot("k7f2-s1", Some("Untitled"), None, listed, false),
        snapshot("k7f2-s2", None, Some("https://example.com/"), vec![], true),
        result(in_window(&save, "e2")),
        result(ActResult {
            element: Some(in_window(&save, "e2")),
        }),
        result(
            Node {
                focused: true,
                value: Some("Navy".into()),
                ..node(
                    Role::TextArea,
                    "",
                    bounds(100, 80, 900, 540),
                    &[Action::Focus, Action::SetText],
                )
            }
            .alone("e3"),
        ),
        result(Empty {}),
        result(AssistResult { on: true }),
        address(Some("https://example.com/")),
        address(None),
        result(InstalledAppsResult {
            apps: [
                ("com.apple.Notes", "Notes", Some("com.apple.Notes"), None),
                (
                    "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App",
                    "Notepad",
                    None,
                    None,
                ),
                (
                    "Windows PowerShell\\Windows PowerShell.lnk",
                    "Windows PowerShell",
                    None,
                    Some("powershell.exe"),
                ),
            ]
            .map(|(launch_id, name, app_id, program)| InstalledApp {
                launch_id: launch_id.into(),
                name: name.into(),
                app_id: app_id.map(Into::into),
                program: program.map(Into::into),
            })
            .into(),
            truncated: false,
        }),
        result(app("com.apple.Notes", "Notes", 91)),
        result(OpenResult { app: None }),
        result(WindowsResult {
            windows: vec![WindowEntry {
                window_id: "k7f2-w1".into(),
                pid: 42,
                app_id: "com.apple.TextEdit".into(),
                app_name: "TextEdit".into(),
                title: Some("Untitled".into()),
                bounds: bounds(100, 20, 900, 600),
                focused: true,
                minimized: false,
            }],
        }),
        result(WindowInfo {
            app: Some(app("com.apple.TextEdit", "TextEdit", 42)),
            title: Some("Untitled".into()),
            elevated: None,
        }),
        result(DisplaysResult {
            displays: vec![
                Display {
                    display_id: "d1".into(),
                    main: true,
                    bounds: bounds(0, 0, 1512, 945),
                    scale: 2,
                },
                Display {
                    display_id: "d2".into(),
                    main: false,
                    bounds: screen.into(),
                    scale: 1,
                },
            ],
        }),
        result(CaptureResult {
            mime_type: "image/png",
            data_base64: "iVBORw0KGgo=".into(),
            width: 1280,
            height: 720,
            screen_width: 1920,
            screen_height: 1080,
            screen_x: Some(-1920),
            screen_y: Some(-100),
        }),
        result(ActResult { element: None }),
        snapshot(
            "k7f2-s3",
            Some("Long"),
            None,
            vec![Element {
                value_length: Some(20_000),
                ..body.alone("e4")
            }],
            false,
        ),
    ]
    .into_iter()
    .map(Result::unwrap)
    .collect();
    assert_eq!(ours.len(), answers.len());
    for (ours, theirs) in ours.iter().zip(&answers) {
        assert_eq!(*ours, theirs["result"], "{}", theirs["op"]);
        for (element, listed) in elements_of(theirs) {
            assert!(fits(&element, listed), "{element}");
        }
    }
}

#[test]
fn no_listing_has_the_shape_of_a_rejected_answer() {
    let rejected = hands("rejectedAnswers");
    assert!(!rejected.is_empty());
    for answer in &rejected {
        assert!(
            elements_of(answer)
                .iter()
                .any(|(element, listed)| !fits(element, *listed)),
            "the check here lets a rejected answer through: {answer}"
        );
    }
    // The same mistakes, put to the code that makes the answers.
    let everything = [Action::Focus, Action::SetText, Action::Press];
    let nodes: Vec<Node> = [
        (true, Some("hunter2".to_owned())),
        (true, None),
        (false, Some("😀".repeat(700))),
        (false, Some("x".repeat(20_000))),
        (false, Some("short".into())),
        (false, None),
    ]
    .into_iter()
    .map(|(secure, value)| Node {
        secure,
        value,
        ..node(Role::TextField, "Field", bounds(1, 2, 3, 4), &everything)
    })
    .collect();
    let (elements, truncated) = decide::list(&nodes, None, 400);
    assert!(!truncated);
    assert_eq!(elements.len(), nodes.len());
    let printed: Vec<Value> = elements.iter().map(|(_, element)| json!(element)).collect();
    for element in &printed {
        assert!(fits(element, true), "{element}");
    }
    assert!(!json!(printed).to_string().contains("hunter2"));
    assert_eq!(printed[2]["value"], "😀".repeat(500));
    assert_eq!(printed[2]["valueLength"], 1_400);
    assert_eq!(printed[3]["valueLength"], 20_000);
    assert!(printed[4].get("valueLength").is_none());
    for node in &nodes {
        assert!(fits(&json!(node.alone("e1")), false));
    }
}

#[test]
fn details_are_the_fixtures_value_for_value() {
    let details = &fixtures()["hands"]["details"];
    let answers = details["answers"].as_array().unwrap();
    let mut seen = 0;
    for theirs in answers {
        let mut theirs = theirs["result"].clone();
        // This helper never says it; see `Snapshot`.
        theirs.as_object_mut().unwrap().remove("keyTips");
        let text = |value: &Value| value.as_str().map(str::to_owned);
        let elements = theirs["elements"].as_array().unwrap().iter().map(|theirs| {
            assert!(fits(theirs, true), "{theirs}");
            let place = |key: &str| theirs["bounds"][key].as_i64().unwrap() as i32;
            let ours = Node {
                access_key: text(&theirs["accessKey"]),
                link_scheme: text(&theirs["linkScheme"]),
                ..node(
                    from_value(theirs["role"].clone()).unwrap(),
                    theirs["name"].as_str().unwrap(),
                    bounds(place("x"), place("y"), place("width"), place("height")),
                    &from_value::<Vec<Action>>(theirs["actions"].clone()).unwrap(),
                )
            };
            Element {
                parent: text(&theirs["parent"]),
                ..ours.alone(theirs["ref"].as_str().unwrap())
            }
        });
        let ours = result(Snapshot {
            snapshot: text(&theirs["snapshot"]).unwrap(),
            title: text(&theirs["title"]),
            address: text(&theirs["address"]),
            elements: elements.collect(),
            truncated: theirs["truncated"] == true,
            menu_mode: theirs["menuMode"].as_bool(),
        });
        assert_eq!(ours.unwrap(), theirs);
        seen += 1;
    }
    assert!(seen > 0);
    for rejected in details["rejectedAnswers"].as_array().unwrap() {
        if rejected["op"] == "element" {
            assert!(!fits(&rejected["result"], false), "{}", rejected["why"]);
        }
    }
}
