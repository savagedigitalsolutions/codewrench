//! Every request gets exactly one answer, and before the app stops waiting for it, whatever the work
//! on it hangs on. The parts of the work have limits of their own, and those say more about what
//! took so long. This is for what they leave open, and for a request that waits behind another one.

use std::collections::BTreeMap;
use std::sync::mpsc::Sender;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::Instant;

use serde_json::Value;

use crate::note::note;
use crate::protocol::{self, HelperError};

type Late = Box<dyn FnOnce() -> HelperError + Send>;

struct Open {
    id: i64,
    due: Instant,
    late: Late,
}

#[derive(Default)]
struct State {
    count: u64,
    open: BTreeMap<u64, Open>,
    closed: bool,
}

#[derive(Default)]
struct Shared {
    state: Mutex<State>,
    changed: Condvar,
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Answers each request that is due, until it is closed.
    fn watch(&self, lines: &Sender<String>) {
        let mut state = self.lock();
        while !state.closed {
            let now = Instant::now();
            let next = state.open.iter().min_by_key(|(_, open)| open.due);
            state = match next.map(|(ticket, open)| (*ticket, open.due)) {
                None => self
                    .changed
                    .wait(state)
                    .unwrap_or_else(PoisonError::into_inner),
                Some((_, due)) if due > now => {
                    self.changed
                        .wait_timeout(state, due - now)
                        .unwrap_or_else(PoisonError::into_inner)
                        .0
                }
                Some((ticket, _)) => {
                    if let Some(open) = state.open.remove(&ticket) {
                        note("requests", "one had no answer in time");
                        let _ = lines.send(protocol::answer_line(open.id, &Err((open.late)())));
                    }
                    state
                }
            };
        }
    }
}

/// Stands for a request that is to be answered. The app's own ids may repeat.
pub struct Ticket(u64);

#[derive(Clone)]
pub struct Answers {
    lines: Sender<String>,
    shared: Arc<Shared>,
}

impl Answers {
    pub fn new(lines: Sender<String>) -> Self {
        let shared = Arc::<Shared>::default();
        let (watched, late_lines) = (shared.clone(), lines.clone());
        thread::spawn(move || watched.watch(&late_lines));
        Answers { lines, shared }
    }

    /// From here on the request is answered by `due`, with what `late` gives if nothing else came.
    pub fn expect(
        &self,
        id: i64,
        due: Instant,
        late: impl FnOnce() -> HelperError + Send + 'static,
    ) -> Ticket {
        let mut state = self.shared.lock();
        state.count += 1;
        let ticket = state.count;
        let late = Box::new(late);
        state.open.insert(ticket, Open { id, due, late });
        self.shared.changed.notify_all();
        Ticket(ticket)
    }

    /// An answer that comes after the late one is dropped. False when nobody reads any more.
    pub fn give(&self, ticket: Ticket, answer: &Result<Value, HelperError>) -> bool {
        // Sent under the lock, so that no line follows the end of the watch.
        let mut state = self.shared.lock();
        state.open.remove(&ticket.0).is_none_or(|open| {
            self.lines
                .send(protocol::answer_line(open.id, answer))
                .is_ok()
        })
    }

    /// Lets go of the lines, so that their writer can finish.
    pub fn close(self) {
        self.shared.lock().closed = true;
        self.shared.changed.notify_all();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::ErrorCode;
    use std::sync::mpsc;
    use std::time::Duration;

    fn late() -> HelperError {
        HelperError::new(ErrorCode::CaptureFailed, "late")
    }

    fn code_of(line: &str) -> Value {
        serde_json::from_str::<Value>(line).unwrap()["error"]["code"].clone()
    }

    #[test]
    fn work_that_never_returns_is_answered_and_its_own_answer_dropped() {
        let (lines, sent) = mpsc::channel();
        let answers = Answers::new(lines);
        let far = Instant::now() + Duration::from_secs(60);
        let hanging = answers.expect(1, Instant::now() + Duration::from_millis(30), late);
        // Waits behind the hanging one, with more time.
        let waiting = answers.expect(2, far, late);
        let line = sent.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(line.contains(r#""id":1"#), "{line}");
        assert_eq!(code_of(&line), "capture_failed");
        assert!(answers.give(hanging, &Ok(Value::Null)));
        assert!(answers.give(waiting, &Ok(Value::Null)));
        let line = sent.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(line.contains(r#""id":2"#), "{line}");
        answers.close();
        // Every sender is gone, and nothing more was sent.
        assert_eq!(
            sent.recv_timeout(Duration::from_secs(5)),
            Err(mpsc::RecvTimeoutError::Disconnected)
        );
    }
}
