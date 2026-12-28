//! The helper binary over its real pipes: the parts of the protocol that behave the same on
//! every OS.

use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};

use serde_json::{Value, json};

/// The helper under test. `run-tests.mjs` runs these tests away from the build and says where it is.
fn helper() -> String {
    std::env::var("HOST_CONTROL_TEST_HELPER")
        .unwrap_or_else(|_| env!("CARGO_BIN_EXE_codewrench-host-control").to_owned())
}

#[test]
fn speaks_the_protocol_and_exits_when_stdin_closes() {
    let mut child = Command::new(helper())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("helper starts");
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut next = || -> Value { serde_json::from_str(&stdout.next().unwrap().unwrap()).unwrap() };

    assert_eq!(
        next(),
        json!({"event": "ready", "protocol": 1, "os": "windows"})
    );

    // Not JSON, and no id: nothing to answer. The next answer is for id 1.
    writeln!(stdin, "not json").unwrap();
    writeln!(stdin, r#"{{"op":"hello"}}"#).unwrap();
    writeln!(stdin, r#"{{"id":1,"op":"teleport"}}"#).unwrap();
    let answer = next();
    assert_eq!(answer["id"], 1);
    assert_eq!(answer["ok"], false);
    assert_eq!(answer["error"]["code"], "invalid_request");

    writeln!(stdin, r#"{{"id":2,"op":"hello"}}"#).unwrap();
    let answer = next();
    assert_eq!(answer["id"], 2);
    if cfg!(windows) {
        assert_eq!(answer["result"]["protocol"], 1);
        assert_eq!(answer["result"]["os"], "windows");
    } else {
        assert_eq!(answer["error"]["code"], "unsupported");
    }

    drop(stdin);
    assert!(child.wait().unwrap().success());
}

#[test]
fn semantic_requests_reject_missing_identity_and_redact_errors() {
    let mut child = Command::new(helper())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    for request in [
        json!({"id":1,"op":"activateApp","pid":0,"appId":"edit.exe"}),
        json!({"id":2,"op":"focusedText","pid":5,"appId":""}),
        json!({"id":3,"op":"replaceText","pid":5,"appId":"edit.exe","target":"opaque","expected":"private","text":{"private":true}}),
        json!({"id":4,"op":"replaceText","pid":5,"appId":"edit.exe","target":"opaque","expected":"private","text":""}),
    ] {
        writeln!(stdin, "{request}").unwrap();
    }
    drop(stdin);
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    let stdout = String::from_utf8(output.stdout).unwrap();
    assert!(!stdout.contains("private"));
    assert!(output.stderr.is_empty());
    let answers: Vec<Value> = stdout
        .lines()
        .skip(1)
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(answers.len(), 4);
    for answer in &answers[..3] {
        assert_eq!(answer["error"]["code"], "invalid_request");
    }
    assert_eq!(
        answers[3]["error"]["code"],
        if cfg!(windows) {
            "permission_denied"
        } else {
            "unsupported"
        }
    );
}

/// Work by name carries what people wrote and what is on screen, so nothing of a request may
/// come back in an error, and a request that is not in the contract never reaches the system.
#[test]
fn working_by_name_never_repeats_the_request() {
    let app = json!({"pid": 2_000_000_000, "appId": "private.exe"});
    let with = |mut request: Value| {
        for (key, value) in app.as_object().unwrap() {
            request[key] = value.clone();
        }
        request
    };
    let aimed = |mut request: Value| {
        request["snapshot"] = json!("private");
        request["ref"] = json!("private");
        request["expect"] = json!({"role": "button", "name": "private"});
        with(request)
    };
    let valid = [
        with(json!({"op": "elements", "max": 5, "query": "private"})),
        aimed(json!({"op": "element"})),
        aimed(json!({"op": "act", "action": "press"})),
        aimed(json!({"op": "setText", "text": "private", "expected": "private"})),
        with(json!({"op": "menu", "path": ["private", "private"]})),
        with(json!({"op": "assist", "on": true})),
        with(json!({"op": "pageAddress"})),
    ];
    let invalid = [
        with(json!({"op": "elements", "max": 5, "query": ["private"]})),
        aimed(json!({"op": "act", "action": "private"})),
        aimed(json!({"op": "setText", "expected": "private", "text": {"private": true}})),
        with(json!({"op": "menu", "path": "private"})),
        json!({"op": "launchApp", "launchId": ""}),
        json!({"op": "openTarget", "target": ""}),
    ];

    let mut child = Command::new(helper())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    for (id, request) in valid.iter().chain(&invalid).enumerate() {
        let mut request = request.clone();
        request["id"] = json!(id + 1);
        writeln!(stdin, "{request}").unwrap();
    }
    drop(stdin);
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    let stdout = String::from_utf8(output.stdout).unwrap();
    assert!(!stdout.contains("private"));
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert!(!stderr.contains("private"), "{stderr}");
    // What the helper says about its own work. Of these requests only `assist` has a reason to, as
    // there is no such process; the others are for a computer too slow to answer in time.
    let known = [
        "assist: Process identity could not be verified.",
        "assist: Windows did not answer in time while checking which app it is.",
        "requests: one had no answer in time",
    ];
    for line in stderr.lines() {
        assert!(known.contains(&line), "{stderr}");
    }

    let answers: Vec<Value> = stdout
        .lines()
        .skip(1)
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(answers.len(), valid.len() + invalid.len());
    for (index, answer) in answers.iter().enumerate() {
        assert_eq!(answer["ok"], false, "request {index}");
        let refused = answer["error"]["code"] == "invalid_request";
        assert_eq!(refused, index >= valid.len(), "request {index}");
    }
}
