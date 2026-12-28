//! Work that may never come back. It runs on a thread of its own, which is left behind when the
//! time is up: the caller answers and takes the next request. Such work must own what it uses, or
//! hold a clone of it, and take no lock that a later request needs.

use std::ops::Deref;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock, Mutex, PoisonError, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use crate::note::note;
use crate::protocol::{ErrorCode, HelperError};

/// Runs `work` on its own thread and gives up on it after `limit`.
pub fn within<T: Send + 'static>(
    limit: Duration,
    work: impl FnOnce() -> T + Send + 'static,
) -> Option<T> {
    begin(work)?.recv_timeout(limit).ok()
}

/// `work` on each item, until `deadline`. For a worker whose caller gives up: without it, the worker
/// would go on asking the app and be in the way of the next request.
pub fn each_until<T, R>(
    deadline: Instant,
    items: impl IntoIterator<Item = T>,
    work: impl FnMut(T) -> R,
) -> Vec<R> {
    items
        .into_iter()
        .take_while(|_| Instant::now() < deadline)
        .map(work)
        .collect()
}

/// Runs `work` on its own thread. The answer arrives on the receiver, if it ever does.
pub fn begin<T: Send + 'static>(
    work: impl FnOnce() -> T + Send + 'static,
) -> Option<mpsc::Receiver<T>> {
    let (sender, receiver) = mpsc::sync_channel(1);
    thread::Builder::new()
        .spawn(move || {
            let _ = sender.send(work());
        })
        .ok()?;
    Some(receiver)
}

/// One part of a request that asks Windows something.
pub struct Step {
    /// Said to the caller when the time is up: "Windows did not answer in time while …".
    pub doing: &'static str,
    pub limit: Duration,
}

impl Step {
    pub fn run<T: Send + 'static>(
        &self,
        work: impl FnOnce() -> T + Send + 'static,
    ) -> Result<T, HelperError> {
        in_steps(self.limit, self.doing, |_| work())
    }
}

/// What such work is at.
#[derive(Clone)]
pub struct Doing(Arc<Mutex<&'static str>>);

impl Doing {
    /// Names the next step, as in `Step`.
    pub fn now(&self, doing: &'static str) {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) = doing;
    }

    fn get(&self) -> &'static str {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Several steps with one time limit for all of them. The error names the one it stopped at.
pub fn in_steps<T: Send + 'static>(
    limit: Duration,
    first: &'static str,
    work: impl FnOnce(&Doing) -> T + Send + 'static,
) -> Result<T, HelperError> {
    let doing = Doing(Arc::new(Mutex::new(first)));
    let at = doing.clone();
    within(limit, move || work(&at)).ok_or_else(|| {
        HelperError::new(
            ErrorCode::CaptureFailed,
            format!("Windows did not answer in time while {}.", doing.get()),
        )
    })
}

/// Longer than letting go of anything should take.
const SLOW: Duration = Duration::from_millis(1_000);
/// So many wait only when an app keeps the thread that lets go of them, perhaps for good.
const MANY: usize = 20;

/// Lets go of one thing after another on a single thread, so that an app that answers slowly or never
/// costs one thread and not one for every list.
struct LettingGo {
    queue: mpsc::Sender<Box<dyn Send>>,
    waiting: Arc<AtomicUsize>,
}

impl LettingGo {
    fn new() -> Self {
        let (queue, contents) = mpsc::channel::<Box<dyn Send>>();
        let waiting = Arc::new(AtomicUsize::new(0));
        let left = waiting.clone();
        let _ = begin(move || {
            for content in contents {
                let begun = Instant::now();
                drop(content);
                let took = begun.elapsed();
                let left = left.fetch_sub(1, Ordering::Relaxed) - 1;
                if took >= SLOW {
                    note(
                        "elements",
                        format_args!(
                            "letting go of an old list took {} ms, {left} more wait",
                            took.as_millis()
                        ),
                    );
                }
            }
        });
        LettingGo { queue, waiting }
    }

    /// Never waits. Without the thread the content stays: letting go of it here could hang.
    fn of(&self, content: Box<dyn Send>) {
        // Once each time the line gets this long, not for every list after that.
        if self.waiting.fetch_add(1, Ordering::Relaxed) == MANY {
            note(
                "elements",
                format_args!("more than {MANY} old lists wait to be let go of"),
            );
        }
        if let Err(mpsc::SendError(content)) = self.queue.send(content) {
            std::mem::forget(content);
        }
    }
}

static LETTING_GO: LazyLock<LettingGo> = LazyLock::new(LettingGo::new);

/// Something whose end asks Windows, and so may never be over. It ends on another thread.
pub struct Apart<T: Send + 'static>(Option<T>);

impl<T: Send + 'static> Apart<T> {
    pub fn new(content: T) -> Self {
        Apart(Some(content))
    }
}

impl<T: Send + 'static> Deref for Apart<T> {
    type Target = T;

    fn deref(&self) -> &T {
        self.0.as_ref().expect("only dropping takes it")
    }
}

impl<T: Send + 'static> Drop for Apart<T> {
    fn drop(&mut self) {
        if let Some(content) = self.0.take() {
            LETTING_GO.of(Box::new(content));
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use super::*;

    const LIMIT: Duration = Duration::from_millis(50);
    /// Far more than a loaded machine needs to start a thread, far less than for ever.
    const SOON: Duration = Duration::from_secs(10);

    fn never() {
        loop {
            thread::park();
        }
    }

    #[test]
    fn nothing_more_is_asked_after_the_deadline() {
        let mut asked = Vec::new();
        let answers = each_until(Instant::now() + LIMIT, 1..=100, |item| {
            asked.push(item);
            thread::sleep(LIMIT);
            item
        });
        // The first one takes all the time there is, and is still answered.
        assert!(asked.len() <= 1, "{asked:?}");
        assert_eq!(answers, asked);
        assert!(each_until(Instant::now(), 1..=3, |item| item).is_empty());
        let all = each_until(Instant::now() + SOON, 1..=3, |item| item);
        assert_eq!(all, [1, 2, 3]);
    }

    #[test]
    fn a_step_that_never_returns_is_given_up_on_by_name() {
        let begun = Instant::now();
        let step = Step {
            doing: "finding the window",
            limit: LIMIT,
        };
        let error = step.run(never).unwrap_err();
        assert!(begun.elapsed() >= LIMIT && begun.elapsed() < SOON);
        assert_eq!(error.code, ErrorCode::CaptureFailed);
        assert_eq!(
            error.message,
            "Windows did not answer in time while finding the window."
        );
    }

    #[test]
    fn steps_given_up_on_do_not_hold_up_the_next_one() {
        let stuck = Step {
            doing: "waiting",
            limit: LIMIT,
        };
        for _ in 0..5 {
            assert!(stuck.run(never).is_err());
        }
        let next = Step {
            doing: "counting",
            limit: SOON,
        };
        assert_eq!(next.run(|| 7).unwrap(), 7);
    }

    #[test]
    fn the_error_names_the_step_that_never_returned() {
        let error = in_steps(LIMIT, "finding the window", |doing| {
            doing.now("reading the window");
            never()
        })
        .unwrap_err();
        assert_eq!(
            error.message,
            "Windows did not answer in time while reading the window."
        );
    }

    #[test]
    fn letting_go_of_something_that_never_ends_holds_nothing_up() {
        struct Stuck(mpsc::Sender<()>);
        impl Drop for Stuck {
            fn drop(&mut self) {
                let _ = self.0.send(());
                never();
            }
        }
        let (sender, dropped) = mpsc::channel();
        let kept = Apart::new(vec![Stuck(sender)]);
        assert_eq!(kept.len(), 1);
        let (done, over) = mpsc::channel();
        thread::spawn(move || {
            drop(kept);
            let _ = done.send(());
        });
        assert_eq!(over.recv_timeout(SOON), Ok(()));
        assert_eq!(dropped.recv_timeout(SOON), Ok(()));
    }

    #[test]
    fn one_thread_lets_go_of_everything() {
        struct Slow(mpsc::Receiver<()>, mpsc::Sender<thread::ThreadId>);
        impl Drop for Slow {
            fn drop(&mut self) {
                let _ = self.1.send(thread::current().id());
                let _ = self.0.recv();
            }
        }
        let letting_go = LettingGo::new();
        let (sender, on) = mpsc::channel();
        let ends = [(); 3].map(|()| {
            let (end, ended) = mpsc::channel();
            letting_go.of(Box::new(Slow(ended, sender.clone())));
            end
        });
        let first = on.recv_timeout(SOON).unwrap();
        // The others wait for the first one, and are counted.
        assert!(on.recv_timeout(Duration::from_millis(50)).is_err());
        assert_eq!(letting_go.waiting.load(Ordering::Relaxed), 3);
        drop(ends);
        for _ in 0..2 {
            assert_eq!(on.recv_timeout(SOON), Ok(first));
        }
    }

    #[test]
    fn a_step_keeps_the_answer_of_its_work() {
        let step = Step {
            doing: "asking",
            limit: SOON,
        };
        let refused = step.run(|| Err::<(), _>("no")).unwrap();
        assert_eq!(refused, Err("no"));
    }
}
