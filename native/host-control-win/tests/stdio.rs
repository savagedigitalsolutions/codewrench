//! The helper binary over its real pipes: the parts of the protocol that behave the same on
//! every OS.

use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};

use serde_json::{Value, json};

#[test]
fn speaks_the_protocol_and_exits_when_stdin_closes() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_codewrench-host-control"))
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
