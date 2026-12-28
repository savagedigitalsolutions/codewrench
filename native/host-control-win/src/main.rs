//! The Windows host control helper: `apps/desktop/src/hostControl/helperProtocol.ts` over stdin
//! and stdout. It reports what is on screen and posts the input it is told to; the app decides
//! everything else. Elsewhere it starts and answers every request with "unsupported".

mod answers;
#[cfg_attr(not(windows), allow(dead_code))]
mod around;
#[cfg_attr(not(windows), allow(dead_code))]
mod bounded;
#[cfg_attr(not(windows), allow(dead_code))]
mod decide;
#[cfg_attr(not(windows), allow(dead_code))]
mod details;
#[cfg_attr(not(windows), allow(dead_code))]
mod filling;
#[cfg_attr(not(windows), allow(dead_code))]
mod hands;
#[cfg_attr(not(windows), allow(dead_code))]
mod note;
#[cfg_attr(not(windows), allow(dead_code))]
mod opening;
#[cfg_attr(not(windows), allow(dead_code))]
mod page;
#[cfg_attr(not(windows), allow(dead_code))]
mod page_search;
#[cfg_attr(not(windows), allow(dead_code))]
mod permit;
#[cfg_attr(not(windows), allow(dead_code))]
mod place;
#[cfg_attr(not(windows), allow(dead_code))]
mod proof;
#[cfg_attr(not(windows), allow(dead_code))]
mod protocol;
#[cfg(not(windows))]
mod unsupported;
#[cfg(windows)]
mod win;

use std::io::{self, BufRead, BufWriter, Write};
use std::sync::mpsc;
use std::thread;
use std::time::Instant;

use answers::{Answers, Ticket};
use permit::{Permit, Stop};
use protocol::{ErrorCode, HelperError, Parsed, Request};
#[cfg(not(windows))]
use unsupported::Host;
#[cfg(windows)]
use win::Host;

/// Lines come from the request loop and the input watch thread, so one thread writes them all.
fn spawn_writer() -> (mpsc::Sender<String>, thread::JoinHandle<()>) {
    let (sender, receiver) = mpsc::channel::<String>();
    let writer = thread::spawn(move || {
        let mut out = BufWriter::new(io::stdout().lock());
        for line in receiver {
            if writeln!(out, "{line}").and_then(|()| out.flush()).is_err() {
                return;
            }
        }
    });
    (sender, writer)
}

/// One line of stdin with the permit for what it asks. The app turns the input watch off when the
/// owner presses Stop, and that must reach what is still running or waiting in the queue.
fn read_line(line: &str, stop: &Stop) -> (Parsed, Permit) {
    let parsed = protocol::parse_line(line);
    if let Parsed::Request {
        request: Request::Watch { on: false },
        ..
    } = parsed
    {
        stop.now();
    }
    let limit = match &parsed {
        Parsed::Request { request, .. } => decide::limit(request),
        _ => permit::LIMIT,
    };
    (parsed, stop.permit(Instant::now(), limit))
}

/// A request that will be answered, whatever becomes of the work on it.
struct Asked {
    request: Result<Request, HelperError>,
    permit: Permit,
    ticket: Ticket,
}

/// What is said when the work on a request has no answer in time. One that is not valid has its
/// answer already and only waited behind another one.
fn late_answer(
    request: &Result<Request, HelperError>,
    permit: Permit,
) -> impl FnOnce() -> HelperError + Send + 'static {
    let known = request
        .as_ref()
        .map(decide::when_late)
        .map_err(Clone::clone);
    move || known.map_or_else(|error| error, |kind| decide::late(kind, &permit))
}

/// Counts from when the line was read: a request can wait behind another one.
fn expect(parsed: Parsed, permit: Permit, answers: &Answers) -> Option<Asked> {
    let (id, request) = match parsed {
        Parsed::Ignored => return None,
        Parsed::Invalid { id, message } => (
            id,
            Err(HelperError::new(ErrorCode::InvalidRequest, message)),
        ),
        Parsed::Request { id, request } => (id, Ok(request)),
    };
    let limit = request.as_ref().map_or(permit::LIMIT, decide::answer_limit);
    let late = late_answer(&request, permit.clone());
    let ticket = answers.expect(id, Instant::now() + limit, late);
    Some(Asked {
        request,
        permit,
        ticket,
    })
}

/// Reads requests in a thread of its own, so that Stop is heard while one is being worked on.
fn spawn_reader(stop: Stop, answers: Answers) -> mpsc::Receiver<Asked> {
    let (sender, receiver) = mpsc::channel();
    thread::spawn(move || {
        for line in io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            let (parsed, permit) = read_line(&line, &stop);
            let Some(asked) = expect(parsed, permit, &answers) else {
                continue;
            };
            if sender.send(asked).is_err() {
                break;
            }
        }
        // The app is gone or done.
        stop.now();
    });
    receiver
}

fn main() {
    let (lines, writer) = spawn_writer();
    let stop = Stop::default();
    let mut host = Host::new(lines.clone(), stop.clone());
    let _ = lines.send(protocol::ready_line());
    let answers = Answers::new(lines);

    for asked in spawn_reader(stop, answers.clone()) {
        let answer = asked
            .request
            .and_then(|request| host.handle(request, &asked.permit));
        if !answers.give(asked.ticket, &answer) {
            break;
        }
    }

    // stdin closed: the app is gone or done. Unhook before exiting.
    host.shutdown();
    // The Windows host holds a line sender; it must go before the writer can finish.
    #[allow(clippy::drop_non_drop)]
    drop(host);
    answers.close();
    let _ = writer.join();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn turning_the_watch_off_stops_what_came_before_it() {
        let stop = Stop::default();
        let (_, before) = read_line(r#"{"id":1,"op":"hello"}"#, &stop);
        let (_, on) = read_line(r#"{"id":2,"op":"watch","on":true}"#, &stop);
        assert!(before.holds() && on.holds());
        let (off, off_permit) = read_line(r#"{"id":3,"op":"watch","on":false}"#, &stop);
        assert!(matches!(
            off,
            Parsed::Request {
                request: Request::Watch { on: false },
                ..
            }
        ));
        assert!(!before.holds() && !on.holds());
        let (_, after) = read_line(r#"{"id":4,"op":"hello"}"#, &stop);
        assert!(off_permit.holds() && after.holds());
    }

    #[test]
    fn a_request_that_is_not_valid_is_told_so_even_when_it_waited_too_long() {
        let stop = Stop::default();
        let (parsed, permit) = read_line(r#"{"id":1,"op":"act"}"#, &stop);
        let Parsed::Invalid { message, .. } = parsed else {
            panic!("{parsed:?}");
        };
        let invalid = HelperError::new(ErrorCode::InvalidRequest, message);
        assert_eq!(late_answer(&Err(invalid.clone()), permit)(), invalid);
    }
}
