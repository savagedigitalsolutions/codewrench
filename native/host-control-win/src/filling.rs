//! Waiting for a browser to describe its page after it was asked to, and when that counts as done.

use std::fmt;
use std::time::Duration;

/// How long a page may take to describe itself after it was asked to.
pub const LIMIT: Duration = Duration::from_millis(6_000);
/// Between two looks.
const PAUSE: Duration = Duration::from_millis(200);
/// How much longer than the one before it a look may take.
const MARGIN: Duration = Duration::from_millis(300);

/// What one look at a browser window found.
#[derive(Debug, Default, Clone, Copy, PartialEq)]
pub struct Look {
    /// Elements of the window around its pages: tabs, buttons, the address bar.
    pub frame: usize,
    /// Elements of its pages. One is a page that is announced but not described yet.
    pub page: usize,
    /// Nothing was left out: the time was enough and every element answered.
    pub whole: bool,
}

impl Look {
    /// `pages` holds the elements of each topmost page, the page itself included.
    pub fn of(frame: usize, pages: &[usize], whole: bool) -> Self {
        // Counting more of a large page takes a different time at each look, and any number of pages
        // without content are still only announced.
        let most = if pages.iter().any(|&page| page > 1) {
            1_000
        } else {
            1
        };
        Look {
            frame,
            page: pages.iter().sum::<usize>().min(most),
            whole,
        }
    }
}

/// A browser window as the wait sees it. Times count from the start of the wait.
pub trait Browser {
    fn now(&self) -> Duration;
    /// Asks it to describe its page.
    fn ask(&mut self);
    /// Counts what it describes now; what is not reached at `until` is left out.
    fn look(&mut self, until: Duration) -> Look;
    fn rest(&mut self, pause: Duration);
}

/// How the wait ended. Shown as numbers only, never anything that is on the page.
#[derive(Debug, Default, Clone, Copy, PartialEq)]
pub struct Filled {
    pub readable: bool,
    pub looks: u32,
    pub asked: u32,
    /// Looks that left something out.
    pub cut_short: u32,
    /// When the page's description was first seen.
    pub first_seen: Option<Duration>,
    pub longest_look: Duration,
    pub most: usize,
    pub last: Look,
    pub took: Duration,
}

impl fmt::Display for Filled {
    fn fmt(&self, to: &mut fmt::Formatter<'_>) -> fmt::Result {
        let answer = if self.readable {
            "readable"
        } else {
            "not readable"
        };
        write!(
            to,
            "{answer} after {} ms; {} looks, {} cut short, longest {} ms; asked {} times; \
             page elements last {}, most {}, ",
            self.took.as_millis(),
            self.looks,
            self.cut_short,
            self.longest_look.as_millis(),
            self.asked,
            self.last.page,
            self.most,
        )?;
        match self.first_seen {
            Some(at) => write!(to, "first seen at {} ms", at.as_millis())?,
            None => write!(to, "never seen")?,
        }
        write!(to, "; {} elements around it", self.last.frame)
    }
}

/// Asks until the page describes itself, and waits until it does so in full or `limit` is over.
/// The last look counts: a page that was there before and is not now is not readable. Only a look
/// that `limit` cut off before it reached a page says nothing, and leaves it at what the last
/// complete one said.
pub fn wait(browser: &mut impl Browser, limit: Duration) -> Filled {
    let mut filled = Filled::default();
    let mut seen_whole = false;
    loop {
        // A page that has only just opened may not have been there to hear it.
        if filled.last.page <= 1 {
            browser.ask();
            filled.asked += 1;
        }
        let before = filled.last;
        let began = browser.now();
        let look = browser.look(limit);
        filled.took = browser.now();
        let time = filled.took.saturating_sub(began);
        filled.looks += 1;
        filled.cut_short += u32::from(!look.whole);
        filled.longest_look = filled.longest_look.max(time);
        filled.most = filled.most.max(look.page);
        filled.last = look;
        let seen = look.page > 1;
        if seen && filled.first_seen.is_none() {
            filled.first_seen = Some(filled.took);
        }
        let left = limit.saturating_sub(filled.took);
        if seen {
            seen_whole |= look.whole;
        } else if look.whole || !left.is_zero() {
            seen_whole = false;
        }
        // A page comes in pieces, so it is complete once it stops growing, or as complete as it
        // gets when there is no time for another look.
        if seen && (look.page == before.page || left < PAUSE + time + MARGIN) {
            filled.readable = true;
            return filled;
        }
        if left <= PAUSE {
            filled.readable = seen_whole;
            return filled;
        }
        browser.rest(PAUSE);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const fn ms(milliseconds: u64) -> Duration {
        Duration::from_millis(milliseconds)
    }

    /// A browser with a page of `size(time)` elements at each moment. A look needs
    /// `frame_time(time)` until it reaches the page, and `page_time` for that.
    struct Pretend<F, S> {
        now: Duration,
        frame_time: F,
        page_time: Duration,
        size: S,
        asked_at: Vec<u128>,
    }

    impl<F: Fn(u64) -> u64, S: Fn(u64) -> usize> Browser for Pretend<F, S> {
        fn now(&self) -> Duration {
            self.now
        }
        fn ask(&mut self) {
            self.asked_at.push(self.now.as_millis());
        }
        fn look(&mut self, until: Duration) -> Look {
            // As in the window: once the time is over, nothing more is reached.
            let reached = self.now + ms((self.frame_time)(self.now.as_millis() as u64));
            if reached >= until {
                self.now = self.now.max(until);
                return Look::of(1, &[], false);
            }
            let page = (self.size)(reached.as_millis() as u64);
            let done = reached + self.page_time;
            self.now = done.min(until);
            Look::of(26, &[page], done <= until)
        }
        fn rest(&mut self, pause: Duration) {
            self.now += pause;
        }
    }

    fn waited_for(
        frame_time: impl Fn(u64) -> u64,
        page: u64,
        size: impl Fn(u64) -> usize,
    ) -> (Filled, Vec<u128>) {
        let mut browser = Pretend {
            now: Duration::ZERO,
            frame_time,
            page_time: ms(page),
            size,
            asked_at: Vec::new(),
        };
        let filled = wait(&mut browser, LIMIT);
        assert!(browser.now <= LIMIT, "it took {:?}", browser.now);
        assert_eq!(filled.took, browser.now);
        (filled, browser.asked_at)
    }

    /// Another size at every look, and never as many as are counted.
    fn growing(at: u64) -> usize {
        10 + at as usize / 20
    }

    fn waited(frame: u64, page: u64, size: impl Fn(u64) -> usize) -> (Filled, Vec<u128>) {
        waited_for(|_| frame, page, size)
    }

    #[test]
    fn a_page_counts_once_it_stops_growing() {
        let (filled, asked) = waited(20, 5, |at| {
            if at < 500 {
                1
            } else {
                14.min(at as usize / 50)
            }
        });
        assert!(filled.readable);
        assert_eq!(filled.last.page, 14);
        assert!(filled.took < ms(1_500), "{filled}");
        // It is asked again only until it is there.
        assert!(asked.iter().all(|at| *at < 700), "{asked:?}");
    }

    #[test]
    fn a_page_that_is_seen_but_never_the_same_twice_is_readable_at_the_end() {
        // At some of these speeds the pause before a further look uses up the rest of the time.
        for time in (20..900).step_by(7) {
            let (filled, _) = waited(time, time, growing);
            assert!(filled.readable, "a look took {} ms: {filled}", 2 * time);
        }
    }

    #[test]
    fn a_growing_page_is_waited_for_while_one_more_look_fits() {
        for time in (20..2_600).step_by(20) {
            let (filled, _) = waited(time, 0, growing);
            assert!(filled.readable, "{filled}");
            let left = LIMIT - filled.took;
            assert!(left < PAUSE + ms(time) + MARGIN, "{left:?} left: {filled}");
        }
    }

    #[test]
    fn a_last_look_without_the_time_to_reach_the_page_does_not_overrule_a_complete_one() {
        // The browser gets slow after three seconds.
        let slower = |at| if at < 3_000 { 100 } else { 4_000 };
        let (filled, _) = waited_for(slower, 20, growing);
        assert_eq!((filled.last.page, filled.cut_short), (0, 1));
        assert!(filled.readable, "{filled}");

        // It was already gone at the last complete look.
        let (filled, _) = waited_for(slower, 20, |at| if at < 2_000 { growing(at) } else { 0 });
        assert_eq!((filled.last.page, filled.cut_short), (0, 1));
        assert!(!filled.readable, "{filled}");
    }

    #[test]
    fn pages_that_are_only_announced_are_not_seen() {
        assert!(Look::of(26, &[1, 1, 1], true).page <= 1);
        assert_eq!(Look::of(26, &[], true).page, 0);
        assert_eq!(Look::of(26, &[1, 14], true).page, 15);
        assert_eq!(Look::of(26, &[900, 900], true).page, 1_000);
    }

    #[test]
    fn a_page_that_comes_late_is_readable_when_one_look_at_it_was_finished() {
        for came in (4_000..5_300).step_by(50) {
            let (filled, _) = waited(150, 30, |at| if at < came { 0 } else { 14 });
            assert!(filled.readable, "it came at {came} ms: {filled}");
        }
    }

    #[test]
    fn a_page_that_is_not_described_is_never_readable() {
        for size in [0, 1] {
            for time in [5, 200, 700, 2_600, 7_000] {
                let (filled, asked) = waited(time, 0, |_| size);
                assert!(!filled.readable, "{filled}");
                assert_eq!(filled.first_seen, None);
                assert_eq!(asked.len() as u32, filled.looks);
            }
        }
    }

    #[test]
    fn a_page_that_went_away_is_not_readable() {
        let (filled, _) = waited(100, 20, |at| if at < 2_000 { growing(at) } else { 0 });
        assert!(!filled.readable, "{filled}");
        assert!(filled.first_seen.is_some());
    }

    #[test]
    fn it_tells_in_numbers_why_it_was_not_readable() {
        let (filled, _) = waited(1_500, 0, |_| 0);
        assert_eq!(
            filled.to_string(),
            "not readable after 6000 ms; 4 looks, 1 cut short, longest 1500 ms; asked 4 times; \
             page elements last 0, most 0, never seen; 1 elements around it"
        );
    }
}
