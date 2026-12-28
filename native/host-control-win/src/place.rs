//! Whether an element is still in the row it was listed in. A page can fill the same elements with
//! the contents of another row, and then an "Open" button has kept everything but its meaning.

use crate::decide::Node;
use crate::hands::Role;
use crate::protocol::Rect;

/// So many names tell one row from another.
const MAX_NAMES: usize = 50;

/// The row or list item each element is in, itself included, by its place in the list.
pub fn rows(nodes: &[Node]) -> Vec<Option<usize>> {
    let mut rows: Vec<Option<usize>> = Vec::with_capacity(nodes.len());
    for (at, node) in nodes.iter().enumerate() {
        let is_row = matches!(node.role, Role::Row | Role::ListItem);
        let above = node.parent.and_then(|parent| rows[parent]);
        rows.push(if is_row { Some(at) } else { above });
    }
    rows
}

/// The names listed in one row, without those in a row inside it.
pub fn names_in(row: usize, nodes: &[Node], rows: &[Option<usize>]) -> Vec<String> {
    // A row's elements follow it, so nothing before it needs a look.
    nodes[row..]
        .iter()
        .zip(&rows[row..])
        .filter(|(node, own)| **own == Some(row) && !node.name.trim().is_empty())
        .map(|(node, _)| node.name.clone())
        .take(MAX_NAMES)
        .collect()
}

/// Whether all `listed` names are among those there `now`, in the same order. More may have come
/// into view since.
pub fn is_same(listed: &[String], now: &[String]) -> bool {
    let mut now = now.iter();
    listed.iter().all(|name| now.any(|other| other == name))
}

/// So many pixels come from rounding, not from a change.
const ROUNDING: u32 = 2;

/// How large an element is, and how far from something beside it. Scrolling moves both, so that
/// is no change.
#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Spot {
    size: (i32, i32),
    from_beside: Option<(i32, i32)>,
}

impl Spot {
    pub fn of(element: &Rect, beside: Option<&Rect>) -> Self {
        Spot {
            size: (element.width, element.height),
            from_beside: beside.map(|beside| {
                (
                    element.x.saturating_sub(beside.x),
                    element.y.saturating_sub(beside.y),
                )
            }),
        }
    }

    /// Without something beside it, only the size can tell.
    pub fn is_same(&self, now: &Spot) -> bool {
        let near = |was: (i32, i32), now: (i32, i32)| {
            was.0.abs_diff(now.0) <= ROUNDING && was.1.abs_diff(now.1) <= ROUNDING
        };
        near(self.size, now.size)
            && match (self.from_beside, now.from_beside) {
                (Some(was), Some(now)) => near(was, now),
                _ => true,
            }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hands::Bounds;

    fn node(parent: Option<usize>, role: Role, name: &str) -> Node {
        Node {
            parent,
            role,
            name: name.to_owned(),
            bounds: Bounds {
                x: 0,
                y: 0,
                width: 1,
                height: 1,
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
            actions: Vec::new(),
        }
    }

    fn rect(x: i32, y: i32, width: i32, height: i32) -> Rect {
        Rect {
            x,
            y,
            width,
            height,
        }
    }

    #[test]
    fn a_button_that_scrolled_with_its_row_is_in_the_same_spot() {
        let was = Spot::of(&rect(300, 500, 60, 24), Some(&rect(20, 502, 200, 18)));
        let scrolled = Spot::of(&rect(300, 90, 61, 24), Some(&rect(20, 91, 200, 18)));
        assert!(was.is_same(&scrolled));
    }

    #[test]
    fn a_button_that_moved_or_grew_is_not_in_the_same_spot() {
        let beside = rect(20, 502, 200, 18);
        let was = Spot::of(&rect(300, 500, 60, 24), Some(&beside));
        for now in [
            rect(300, 530, 60, 24),
            rect(340, 500, 60, 24),
            rect(300, 500, 90, 24),
            rect(300, 500, 60, 0),
        ] {
            assert!(!was.is_same(&Spot::of(&now, Some(&beside))), "{now:?}");
        }
        let listed = Spot::of(&rect(300, 500, 60, 24), None);
        assert!(listed.is_same(&Spot::of(&rect(300, 530, 60, 24), Some(&beside))));
        assert!(!listed.is_same(&Spot::of(&rect(300, 500, 90, 24), Some(&beside))));
    }

    fn table(rows: &[&str]) -> Vec<Node> {
        let mut nodes = vec![node(None, Role::Group, "Invoices")];
        for name in rows {
            let row = nodes.len();
            nodes.push(node(Some(0), Role::Row, ""));
            nodes.push(node(Some(row), Role::Text, name));
            nodes.push(node(Some(row), Role::Button, "Open"));
        }
        nodes
    }

    fn row_of(nodes: &[Node], at: usize) -> Vec<String> {
        let rows = rows(nodes);
        names_in(rows[at].expect("in a row"), nodes, &rows)
    }

    #[test]
    fn a_button_belongs_to_the_names_in_its_row() {
        let nodes = table(&["One", "Two"]);
        assert_eq!(rows(&nodes)[0], None);
        assert_eq!(row_of(&nodes, 3), ["One", "Open"]);
        assert_eq!(row_of(&nodes, 6), ["Two", "Open"]);
        assert_eq!(row_of(&nodes, 4), ["Two", "Open"]);
    }

    #[test]
    fn a_row_inside_a_row_is_its_own() {
        let nodes = [
            node(None, Role::ListItem, "Folder"),
            node(Some(0), Role::ListItem, "File"),
            node(Some(1), Role::Button, "Open"),
            node(Some(0), Role::Button, "Close"),
        ];
        assert_eq!(row_of(&nodes, 2), ["File", "Open"]);
        assert_eq!(row_of(&nodes, 3), ["Folder", "Close"]);
    }

    #[test]
    fn a_row_with_other_contents_is_another_row() {
        let names = |names: &[&str]| {
            names
                .iter()
                .map(|name| (*name).to_owned())
                .collect::<Vec<_>>()
        };
        let listed = names(&["Invoice 1", "Open"]);
        assert!(is_same(&listed, &listed));
        assert!(is_same(
            &listed,
            &names(&["New", "Invoice 1", "Paid", "Open"])
        ));
        for other in [&["Invoice 2", "Open"][..], &["Open", "Invoice 1"], &[]] {
            assert!(!is_same(&listed, &names(other)), "{other:?}");
        }
    }
}
