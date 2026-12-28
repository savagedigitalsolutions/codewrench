//! The names around an element of a web page. A page can fill the same elements with the contents
//! of another row, in tables that say they are tables and in plain boxes that do not. A "Delete"
//! button is then the same element with the same name, and only what is around it has changed.

/// So many names on each side tell one place from another.
const MAX_NAMES: usize = 12;
/// So many elements on each side are looked at when a page is listed, and later, when more may
/// have come into view.
const MAX_STEPS: usize = 100;
const MAX_STEPS_LATER: usize = 250;

/// What the walk needs to know of one element.
#[derive(Clone, Default, PartialEq, Debug)]
pub struct Near {
    /// The kind of element, as Windows numbers it.
    pub kind: i32,
    pub name: String,
    /// A page or a window of its own. What is in it and what is outside have nothing to do with
    /// each other.
    pub is_border: bool,
    /// Holds what somebody types, which changes without the place changing.
    pub is_field: bool,
}

#[derive(Clone, Copy, PartialEq)]
pub enum Side {
    Before,
    After,
}

/// The elements of a page, listed earlier or live.
pub trait Tree {
    type At: Clone;
    fn near(&self, at: &Self::At) -> Near;
    fn container(&self, at: &Self::At) -> Option<Self::At>;
    /// The next one on that side in the same container.
    fn beside(&self, at: &Self::At, side: Side) -> Option<Self::At>;
    /// The first element in `at` when it is entered from the start, the last from the end.
    fn inside(&self, at: &Self::At, going: Side) -> Option<Self::At>;
}

/// The names around one element, nearest first.
#[derive(Clone, Default, PartialEq, Debug)]
pub struct Around {
    before: Vec<String>,
    after: Vec<String>,
}

impl Around {
    pub fn of<T: Tree>(tree: &T, start: &T::At) -> Self {
        let names = |side| {
            let mut names: Vec<String> = Vec::new();
            walk(tree, start, side, MAX_STEPS, |_, name| {
                if names.last() != Some(&name) {
                    names.push(name);
                }
                names.len() < MAX_NAMES
            });
            names
        };
        Around {
            before: names(Side::Before),
            after: names(Side::After),
        }
    }

    /// The elements that have these names now, when all of them are still around `start` in the
    /// same order. More may have come into view between them.
    pub fn find<T: Tree>(&self, tree: &T, start: &T::At) -> Option<Vec<(T::At, String)>> {
        let mut found = Vec::new();
        for (side, names) in [(Side::Before, &self.before), (Side::After, &self.after)] {
            let mut missing = names.iter().peekable();
            if missing.peek().is_some() {
                walk(tree, start, side, MAX_STEPS_LATER, |at, name| {
                    if missing.next_if(|wanted| **wanted == name).is_some() {
                        found.push((at.clone(), name));
                    }
                    missing.peek().is_some()
                });
            }
            if missing.peek().is_some() {
                return None;
            }
        }
        Some(found)
    }
}

/// Goes through the names on one side of `start` in the order of the page, until `visit` has
/// enough. It ends at the border of the page, and at the twin of `start`, which is the same button
/// of the next row: names past that one belong to other rows. A twin right beside `start` has no
/// names of its own in between, so there it goes on.
fn walk<T: Tree>(
    tree: &T,
    start: &T::At,
    side: Side,
    steps: usize,
    mut visit: impl FnMut(&T::At, String) -> bool,
) {
    let own = tree.near(start);
    let mut at = start.clone();
    // What is in `start` is part of it, not around it.
    let mut may_enter = false;
    let mut other_seen = false;
    for _ in 0..steps {
        let inside = (may_enter && side == Side::After)
            .then(|| tree.inside(&at, side))
            .flatten();
        let near;
        if let Some(next) = inside.or_else(|| tree.beside(&at, side)) {
            (at, near) = match side {
                Side::After => {
                    let near = tree.near(&next);
                    (next, near)
                }
                Side::Before => last_in(tree, next),
            };
            may_enter = !near.is_border && !near.is_field;
            if near.is_border {
                continue;
            }
        } else {
            let Some(container) = tree.container(&at) else {
                return;
            };
            near = tree.near(&container);
            if near.is_border {
                return;
            }
            at = container;
            may_enter = false;
            // A container comes before what is in it.
            if side == Side::After {
                continue;
            }
        }
        if near.kind == own.kind && near.name == own.name && other_seen {
            return;
        }
        if near.name.trim().is_empty() {
            continue;
        }
        other_seen |= near.name != own.name;
        if !visit(&at, near.name) {
            return;
        }
    }
}

/// The last element in `at`, however deep, or itself when it is empty or not to be entered.
fn last_in<T: Tree>(tree: &T, mut at: T::At) -> (T::At, Near) {
    let mut near = tree.near(&at);
    while !near.is_border && !near.is_field {
        let Some(last) = tree.inside(&at, Side::Before) else {
            break;
        };
        near = tree.near(&last);
        at = last;
    }
    (at, near)
}

/// Elements read earlier, each with its container's place in the same list.
pub struct Listing {
    all: Vec<Near>,
    containers: Vec<Option<usize>>,
    contents: Vec<Vec<usize>>,
    /// The place of each among the contents of its container.
    places: Vec<usize>,
}

impl Listing {
    /// Those in one container must be in the order of the page. Otherwise any order will do.
    pub fn new(elements: impl IntoIterator<Item = (Option<usize>, Near)>) -> Self {
        let (containers, all): (Vec<_>, Vec<_>) = elements.into_iter().unzip();
        let mut contents = vec![Vec::new(); all.len()];
        let mut places = vec![0; all.len()];
        for (at, container) in containers.iter().enumerate() {
            if let Some(container) = *container {
                places[at] = contents[container].len();
                contents[container].push(at);
            }
        }
        Listing {
            all,
            containers,
            contents,
            places,
        }
    }
}

impl Tree for Listing {
    type At = usize;

    fn near(&self, at: &usize) -> Near {
        self.all[*at].clone()
    }

    fn container(&self, at: &usize) -> Option<usize> {
        self.containers[*at]
    }

    fn beside(&self, at: &usize, side: Side) -> Option<usize> {
        let place = match side {
            Side::Before => self.places[*at].checked_sub(1)?,
            Side::After => self.places[*at] + 1,
        };
        self.contents[self.containers[*at]?].get(place).copied()
    }

    fn inside(&self, at: &usize, going: Side) -> Option<usize> {
        match going {
            Side::Before => self.contents[*at].last().copied(),
            Side::After => self.contents[*at].first().copied(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const BOX: i32 = 1;
    const TEXT: i32 = 2;
    const BUTTON: i32 = 3;
    const FIELD: i32 = 4;
    const PAGE: i32 = 5;

    /// A page written down as `(depth, kind, name)`, in the order of the page.
    fn page(title: &str, elements: &[(usize, i32, &str)]) -> Listing {
        let mut open = vec![0];
        let mut all = vec![(None, near(PAGE, title))];
        for (depth, kind, name) in elements {
            open.truncate(*depth);
            all.push((open.last().copied(), near(*kind, name)));
            open.push(all.len() - 1);
        }
        Listing::new(all)
    }

    fn near(kind: i32, name: &str) -> Near {
        Near {
            kind,
            name: name.to_owned(),
            is_border: kind == PAGE,
            is_field: kind == FIELD,
        }
    }

    /// Rows of plain boxes: a name in one, and the buttons in another.
    fn rows(names: &[&str], buttons: &[&'static str]) -> Listing {
        let mut all = vec![(1, TEXT, "Invoices")];
        for name in names {
            all.extend([(1, BOX, ""), (2, BOX, ""), (3, TEXT, *name), (2, BOX, "")]);
            all.extend(buttons.iter().map(|button| (3, BUTTON, *button)));
        }
        all.push((1, TEXT, "Total"));
        page("Billing", &all)
    }

    /// The `nth` button of that name.
    fn button(page: &Listing, name: &str, nth: usize) -> usize {
        (0..page.all.len())
            .filter(|at| page.all[*at].kind == BUTTON && page.all[*at].name == name)
            .nth(nth)
            .expect("a button")
    }

    fn is_same(before: &Listing, after: &Listing, name: &str, nth: usize) -> bool {
        Around::of(before, &button(before, name, nth))
            .find(after, &button(after, name, nth))
            .is_some()
    }

    #[test]
    fn a_button_alone_in_its_box_is_known_by_the_names_of_its_row_and_the_next() {
        let page = rows(&["One", "Two", "Three"], &["Delete"]);
        let around = Around::of(&page, &button(&page, "Delete", 1));
        assert_eq!(around.before, ["Two"]);
        assert_eq!(around.after, ["Three"]);
        assert!(around.find(&page, &button(&page, "Delete", 1)).is_some());
        for other in [0, 2] {
            assert!(
                around
                    .find(&page, &button(&page, "Delete", other))
                    .is_none()
            );
        }
    }

    #[test]
    fn a_row_filled_with_another_ones_contents_is_not_the_same() {
        let listed = rows(&["One", "Two", "Three"], &["Delete"]);
        for now in [
            ["Three", "Two", "One"],
            ["Zero", "One", "Two"],
            ["Two", "Three", "Four"],
        ] {
            let now = rows(&now, &["Delete"]);
            // The middle one of the reversed rows is told by the row after it.
            for nth in 0..3 {
                assert!(!is_same(&listed, &now, "Delete", nth), "{nth}");
            }
        }
    }

    #[test]
    fn several_buttons_in_one_box_each_look_past_the_others() {
        let listed = rows(&["One", "Two", "Three"], &["Edit", "Delete"]);
        let now = rows(&["Two", "Three", "Four"], &["Edit", "Delete"]);
        for name in ["Edit", "Delete"] {
            for nth in 0..3 {
                assert!(is_same(&listed, &listed, name, nth));
                assert!(!is_same(&listed, &now, name, nth), "{name} {nth}");
            }
        }
    }

    #[test]
    fn buttons_right_beside_each_other_look_past_their_twins() {
        let columns = |names: [&'static str; 3]| {
            let names = names.map(|name| (2, TEXT, name));
            let buttons = [(2, BUTTON, "Delete"); 3];
            let mut all = vec![(1, BOX, "")];
            all.extend(names);
            all.push((1, BOX, ""));
            all.extend(buttons);
            page("Billing", &all)
        };
        let listed = columns(["One", "Two", "Three"]);
        let now = columns(["Two", "Three", "Four"]);
        for nth in 0..3 {
            assert!(is_same(&listed, &listed, "Delete", nth));
            assert!(!is_same(&listed, &now, "Delete", nth));
        }
    }

    #[test]
    fn more_may_come_into_view_but_nothing_may_go() {
        let short = page("Billing", &[(1, TEXT, "One"), (1, BUTTON, "Delete")]);
        let long = page(
            "Billing",
            &[
                (1, TEXT, "One"),
                (1, BOX, "Paid"),
                (2, TEXT, "Today"),
                (1, BUTTON, "Delete"),
                (1, TEXT, "Total"),
            ],
        );
        assert!(is_same(&short, &long, "Delete", 0));
        assert!(!is_same(&long, &short, "Delete", 0));
    }

    #[test]
    fn the_page_title_what_is_typed_and_a_page_inside_do_not_count() {
        let shown = |title, typed, advert| {
            page(
                title,
                &[
                    (1, TEXT, "One"),
                    (1, FIELD, "Search"),
                    (2, TEXT, typed),
                    (1, BOX, ""),
                    (2, PAGE, advert),
                    (3, TEXT, advert),
                    (1, BUTTON, "Delete"),
                    (2, TEXT, typed),
                    (1, PAGE, advert),
                    (2, TEXT, advert),
                    (1, TEXT, "Total"),
                ],
            )
        };
        let listed = shown("Billing", "a", "Buy");
        let around = Around::of(&listed, &button(&listed, "Delete", 0));
        assert_eq!(around.before, ["Search", "One"]);
        assert_eq!(around.after, ["Total"]);
        let now = shown("(1) Billing", "b", "Sell");
        assert!(is_same(&listed, &now, "Delete", 0));
    }

    #[test]
    fn a_container_counts_once_and_the_order_of_reading_does_not() {
        let elements = [
            (None, near(PAGE, "Billing")),
            (Some(0), near(BOX, "First")),
            (Some(0), near(BOX, "Second")),
            (Some(1), near(TEXT, "One")),
            (Some(2), near(BUTTON, "Delete")),
            (Some(2), near(TEXT, "Two")),
        ];
        let by_levels = Listing::new(elements);
        let around = Around::of(&by_levels, &4);
        assert_eq!(around.before, ["Second", "One", "First"]);
        assert_eq!(around.after, ["Two"]);
    }

    #[test]
    fn it_looks_only_so_far() {
        let names: Vec<String> = (0..40).map(|number| number.to_string()).collect();
        let mut all: Vec<_> = names.iter().map(|name| (1, TEXT, name.as_str())).collect();
        all.push((1, BUTTON, "Delete"));
        let long = page("Billing", &all);
        let around = Around::of(&long, &button(&long, "Delete", 0));
        assert_eq!(around.before.len(), MAX_NAMES);
        assert_eq!(around.before[0], "39");
    }
}
