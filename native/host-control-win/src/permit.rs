//! Whether work may still change anything on the computer. An operation that ran out of time, or
//! was stopped by the owner, can still be running in another thread: it asks here right before
//! each change it makes. A permit also ends by itself, before the app gives up on the answer: a
//! request can wait in the queue for longer than the app waits for it.

use std::sync::{Arc, Mutex, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

/// The app waits 10 s for most answers. See `DEFAULT_TIMEOUT_MS` in `HostHelperProcess.ts`.
pub const LIMIT: Duration = Duration::from_millis(9_000);
/// For what the app waits 15 s for: input, and `act`.
pub const LONG_LIMIT: Duration = Duration::from_millis(14_000);
/// The app takes the owner's movement for a takeover only some time after it began to act, so
/// movement leaves younger work alone.
pub const MOVEMENT_GRACE: Duration = Duration::from_millis(2_000);

/// How soon a rest ends after a stop.
const STEP: Duration = Duration::from_millis(20);
/// The most of a rest that is over after one step, however late it ended. The whole machine stood
/// still in the rest of it, so the app had no time to do what the rest is for.
const LONGEST_STEP: Duration = Duration::from_millis(50);

#[derive(Debug, Default)]
struct Stopped {
    /// How often everything was stopped.
    times: u64,
    /// What was asked for before this is stopped as well.
    before: Option<Instant>,
}

/// Stops everything that has a permit from it. Later permits are not affected.
#[derive(Debug, Clone, Default)]
pub struct Stop(Arc<Mutex<Stopped>>);

impl Stop {
    fn stopped(&self) -> std::sync::MutexGuard<'_, Stopped> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn now(&self) {
        self.stopped().times += 1;
    }

    /// The owner moved the mouse: stops only what was asked for longer ago than the grace.
    pub fn moved(&self, now: Instant) {
        if let Some(before) = now.checked_sub(MOVEMENT_GRACE) {
            let mut stopped = self.stopped();
            stopped.before = stopped.before.max(Some(before));
        }
    }

    /// `given` is when the request was read, so that its time in the queue counts.
    pub fn permit(&self, given: Instant, limit: Duration) -> Permit {
        Permit {
            stop: self.clone(),
            times: self.stopped().times,
            given,
            until: given + limit,
            state: Arc::default(),
            whole: None,
        }
    }
}

#[derive(Debug, Default)]
struct State {
    begun: bool,
    withdrawn: bool,
}

/// The permission of one operation, shared by the threads that work on it.
#[derive(Debug, Clone)]
pub struct Permit {
    stop: Stop,
    times: u64,
    given: Instant,
    until: Instant,
    state: Arc<Mutex<State>>,
    /// The operation that this is a step of.
    whole: Option<Box<Permit>>,
}

impl Permit {
    /// Asked right before each change. The change may be made only when this is true.
    pub fn begin(&self) -> bool {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        let may = !state.withdrawn
            && !self.stopped()
            && self.whole.as_ref().is_none_or(|whole| whole.begin());
        state.begun |= may;
        may
    }

    /// The same permission for one step of the operation. It tells whether that step had begun,
    /// and can be withdrawn alone.
    pub fn step(&self) -> Permit {
        Permit {
            stop: self.stop.clone(),
            times: self.times,
            given: self.given,
            until: self.until,
            state: Arc::default(),
            whole: Some(Box::new(self.clone())),
        }
    }

    /// Lets the app run for this long, which takes longer when the machine stands still in between.
    /// Gives false, and soon after, when it is stopped.
    pub fn rest(&self, time: Duration) -> bool {
        self.rested(time).is_some()
    }

    /// The same, giving the longest that one step took, or nothing when it is stopped.
    pub fn rested(&self, time: Duration) -> Option<Duration> {
        self.rest_by(time, |step| {
            let begun = Instant::now();
            thread::sleep(step);
            begun.elapsed()
        })
    }

    /// `sleep` gives how long it really took.
    fn rest_by(
        &self,
        time: Duration,
        mut sleep: impl FnMut(Duration) -> Duration,
    ) -> Option<Duration> {
        let mut left = time;
        let mut longest = Duration::ZERO;
        while !left.is_zero() && self.holds() {
            let took = sleep(left.min(STEP));
            left = left.saturating_sub(took.min(LONGEST_STEP));
            longest = longest.max(took);
        }
        self.holds().then_some(longest)
    }

    pub fn begun(&self) -> bool {
        self.state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .begun
    }

    /// Lets no further change begin, and answers whether one already had: then nobody can say
    /// how the operation ended.
    pub fn withdraw(&self) -> bool {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        state.withdrawn = true;
        state.begun
    }

    /// Whether changes may still begin.
    pub fn holds(&self) -> bool {
        let state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        !state.withdrawn && !self.stopped() && self.whole.as_ref().is_none_or(|whole| whole.holds())
    }

    /// When the app stops waiting for the answer, a little early.
    pub fn until(&self) -> Instant {
        self.until
    }

    /// Whether the owner stopped it, however long ago it was given.
    pub fn is_cancelled(&self) -> bool {
        let stopped = self.stop.stopped();
        stopped.times != self.times || stopped.before.is_some_and(|before| self.given < before)
    }

    fn stopped(&self) -> bool {
        self.is_cancelled() || Instant::now() >= self.until
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn permit(stop: &Stop) -> Permit {
        stop.permit(Instant::now(), LIMIT)
    }

    #[test]
    fn nothing_begins_after_the_time_is_up() {
        let permit = permit(&Stop::default());
        let worker = permit.clone();
        assert!(worker.holds());
        assert!(!permit.withdraw());
        assert!(!worker.begin());
        assert!(!worker.holds());
        assert!(!permit.withdraw(), "a refused change never began");
    }

    #[test]
    fn a_change_that_began_leaves_the_end_uncertain() {
        let permit = permit(&Stop::default());
        let worker = permit.clone();
        assert!(worker.begin());
        assert!(permit.withdraw());
        assert!(!worker.begin());
    }

    #[test]
    fn a_step_knows_whether_it_had_begun_itself() {
        let stop = Stop::default();
        let permit = permit(&stop);
        assert!(permit.step().begin());
        assert!(permit.begun(), "a step is part of the whole");
        let last = permit.step();
        assert!(!last.begun());
        assert!(!last.withdraw());
        assert!(!last.begin());
        assert!(permit.holds(), "only that step was given up");
        permit.withdraw();
        let late = permit.step();
        assert!(!late.holds());
        assert!(!late.begin());
        assert!(!late.begun());
        let stopped = stop.permit(Instant::now(), LIMIT).step();
        stop.now();
        assert!(!stopped.begin());
    }

    #[test]
    fn stop_reaches_what_is_running_or_waiting_and_nothing_later() {
        let stop = Stop::default();
        let (running, waiting) = (permit(&stop), permit(&stop));
        assert!(running.begin());
        stop.now();
        assert!(!running.begin());
        assert!(!waiting.begin());
        assert!(!waiting.holds());
        assert!(permit(&stop).begin());
    }

    #[test]
    fn a_permit_ends_with_the_time_the_app_waits_and_the_queue_counts() {
        let stop = Stop::default();
        let long_ago = Instant::now().checked_sub(LIMIT).unwrap();
        let late = stop.permit(long_ago, LIMIT);
        assert!(!late.holds());
        assert!(!late.begin());
        assert!(!late.step().begin());
        assert!(!late.begun());
        assert!(!late.is_cancelled(), "nobody stopped it");
        assert!(stop.permit(long_ago, LONG_LIMIT).begin());
        stop.now();
        assert!(late.is_cancelled());
    }

    #[test]
    fn the_owners_movement_stops_only_older_work() {
        let stop = Stop::default();
        let now = Instant::now();
        let old = stop.permit(now, LIMIT);
        let young = stop.permit(now + Duration::from_millis(1_000), LIMIT);
        let step = old.step();
        stop.moved(now + MOVEMENT_GRACE);
        assert!(old.holds() && step.holds());
        stop.moved(now + MOVEMENT_GRACE + Duration::from_millis(1));
        assert!(!old.begin());
        assert!(!step.begin());
        assert!(young.begin());
        // An older movement takes nothing back.
        stop.moved(now);
        assert!(!old.holds());
    }

    #[test]
    fn a_rest_does_not_count_the_time_in_which_the_machine_stood_still() {
        let permit = Stop::default().permit(Instant::now(), LONG_LIMIT);
        let steps = |stood_still: Duration| {
            let mut steps = 0;
            let longest = permit.rest_by(Duration::from_millis(250), |step| {
                steps += 1;
                if steps == 2 { stood_still } else { step }
            });
            assert_eq!(longest, Some(stood_still));
            steps
        };
        assert_eq!(steps(STEP), 13);
        assert_eq!(steps(Duration::from_millis(1_660)), 11);
    }

    #[test]
    fn a_rest_ends_soon_after_a_stop() {
        let stop = Stop::default();
        let permit = stop.permit(Instant::now(), LONG_LIMIT);
        let begun = Instant::now();
        assert!(permit.rest(STEP * 2));
        assert!(begun.elapsed() >= STEP * 2);
        let resting = thread::spawn(move || permit.rest(LIMIT));
        stop.now();
        assert!(!resting.join().unwrap());
        assert!(begun.elapsed() < LIMIT / 2);
    }
}
