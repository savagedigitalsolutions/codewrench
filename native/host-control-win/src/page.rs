//! Which page a browser window shows, from what its documents and the window itself say.

use crate::hands::{MAX_ADDRESS_UNITS, units};

/// What was read from a window about the page in it.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct Seen {
    /// The address each of its topmost documents gives for itself, side panels included.
    pub documents: Vec<Option<String>>,
    /// What the address bar shows while nobody types in it. It is shortened, so it can only
    /// confirm or contradict a document.
    pub bar: Option<String>,
    /// The window was looked through to the end.
    pub complete: bool,
    /// The window has a place where a browser engine draws a page, or one may appear in it.
    pub draws_page: bool,
}

#[derive(Debug, PartialEq)]
pub enum Page {
    At(String),
    /// The window has no page.
    None,
    /// There is or may be a page, and which one cannot be told.
    Unclear,
}

impl Seen {
    pub fn page(&self) -> Page {
        // Chrome draws some of its own bars and bubbles as pages.
        let mut documents = self
            .documents
            .iter()
            .filter(|document| !document.as_deref().is_some_and(is_part_of_browser));
        let Some(first) = documents.next() else {
            return if self.complete && !self.draws_page {
                Page::None
            } else {
                Page::Unclear
            };
        };
        let Some(address) = first.as_deref().filter(|address| !address.is_empty()) else {
            return Page::Unclear;
        };
        if documents.any(|other| other != first) {
            return Page::Unclear;
        }
        let known = match self.bar.as_deref().and_then(|bar| agrees(bar, address)) {
            Some(agrees) => agrees,
            // Among what was not reached there may be another page.
            None => self.complete,
        };
        match shortened(address) {
            Some(address) if known => Page::At(address.to_owned()),
            _ => Page::Unclear,
        }
    }
}

fn is_part_of_browser(address: &str) -> bool {
    let (scheme, host, _) = parts(address);
    matches!(scheme.as_str(), "chrome" | "edge") && host.ends_with(".top-chrome")
}

/// The address, without its fragment and then its query when it is too long to be passed on.
fn shortened(address: &str) -> Option<&str> {
    let without_fragment = address.split('#').next()?;
    let without_query = without_fragment.split('?').next()?;
    [address, without_fragment, without_query]
        .into_iter()
        .find(|address| units(address) <= MAX_ADDRESS_UNITS)
}

/// Whether the address bar shows the same site and path as `address`. Nothing when it holds no
/// address: it is empty on a new tab, and some browsers keep search words in it.
fn agrees(bar: &str, address: &str) -> Option<bool> {
    let bar = bar.trim();
    if bar == address {
        return Some(true);
    }
    let is_file = bar.starts_with('/') || bar.get(1..3).is_some_and(|start| start == ":/");
    if bar.contains(char::is_whitespace) || !bar.contains(['.', ':', '/']) || is_file {
        return None;
    }
    let ((bar_scheme, bar_host, bar_path), (scheme, host, path)) = (parts(bar), parts(address));
    // One of them may write an international name in letters and the other in its coded form.
    let is_coded = |host: &str| host.split('.').any(|label| label.starts_with("xn--"));
    let same_host = bar_host == host
        || (is_coded(&host) && !bar_host.is_ascii())
        || (is_coded(&bar_host) && !host.is_ascii());
    Some(bar_scheme == scheme && same_host && bar_path == path)
}

/// Scheme, host and path in one way of writing them. The bar leaves out `https://` and `www.`, and
/// Edge has its own name for Chrome's inner pages.
fn parts(address: &str) -> (String, String, String) {
    let plain = address.split(['#', '?']).next().unwrap_or("");
    let (scheme, rest) = plain.split_once("://").unwrap_or(("https", plain));
    let scheme = match scheme.to_lowercase().as_str() {
        "http" | "https" => "https".to_owned(),
        "edge" => "chrome".to_owned(),
        other => other.to_owned(),
    };
    let (host, path) = rest.split_once('/').unwrap_or((rest, ""));
    let host = host.rsplit('@').next().unwrap_or("").to_lowercase();
    let host = host.strip_prefix("www.").unwrap_or(&host);
    let host = [":443", ":80"]
        .iter()
        .find_map(|port| host.strip_suffix(port))
        .unwrap_or(host);
    (
        scheme,
        host.to_owned(),
        decoded(path).trim_end_matches('/').to_owned(),
    )
}

/// `path` with its `%41` written as `A`.
fn decoded(path: &str) -> String {
    let bytes = path.as_bytes();
    let mut plain = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        let code = (bytes[at] == b'%')
            .then(|| path.get(at + 1..at + 3))
            .flatten()
            .and_then(|code| u8::from_str_radix(code, 16).ok());
        plain.push(code.unwrap_or(bytes[at]));
        at += if code.is_some() { 3 } else { 1 };
    }
    String::from_utf8_lossy(&plain).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    const BANK: &str = "https://www.bank.test/accounts/pay?from=1#now";

    fn seen(documents: &[&str]) -> Seen {
        Seen {
            documents: documents.iter().map(|one| Some((*one).into())).collect(),
            bar: None,
            complete: true,
            draws_page: !documents.is_empty(),
        }
    }

    fn at(address: &str) -> Page {
        Page::At(address.to_owned())
    }

    #[test]
    fn one_page_is_told_as_its_document_gives_it() {
        for address in [
            BANK,
            "chrome://settings/",
            "about:blank",
            "file:///C:/a.html",
        ] {
            assert_eq!(seen(&[address]).page(), at(address));
        }
        assert_eq!(seen(&[BANK, BANK]).page(), at(BANK));
    }

    #[test]
    fn no_page_is_said_only_after_a_whole_search_of_a_window_that_draws_none() {
        assert_eq!(seen(&[]).page(), Page::None);
        let cut_short = Seen {
            complete: false,
            ..seen(&[])
        };
        assert_eq!(cut_short.page(), Page::Unclear);
        // A browser that has not described its page yet, or a minimised one.
        let silent = Seen {
            draws_page: true,
            ..seen(&[])
        };
        assert_eq!(silent.page(), Page::Unclear);
    }

    #[test]
    fn a_page_beside_another_is_unclear_and_never_missing() {
        for other in [
            "https://assistant.test/panel",
            "devtools://devtools/x.html",
            "",
        ] {
            assert_eq!(seen(&[BANK, other]).page(), Page::Unclear);
            assert_eq!(seen(&[other, BANK]).page(), Page::Unclear);
        }
        let mut one_silent = seen(&[BANK]);
        one_silent.documents.push(None);
        assert_eq!(one_silent.page(), Page::Unclear);
        one_silent.documents.remove(0);
        assert_eq!(one_silent.page(), Page::Unclear);
    }

    #[test]
    fn the_browsers_own_bars_are_not_pages() {
        let bar = "chrome://webui-toolbar.top-chrome/";
        assert_eq!(seen(&[bar, BANK]).page(), at(BANK));
        assert_eq!(seen(&[bar]).page(), Page::Unclear);
    }

    #[test]
    fn the_window_can_confirm_a_page_or_contradict_it() {
        let with = |bar: &str, complete| {
            Seen {
                bar: Some(bar.into()),
                complete,
                ..seen(&[BANK])
            }
            .page()
        };
        for complete in [true, false] {
            assert_eq!(
                with("bank.test/accounts/pay?from=1#now", complete),
                at(BANK)
            );
            assert_eq!(
                with("https://www.bank.test/accounts/pay", complete),
                at(BANK)
            );
            for other in ["bank.test", "bank.test/accounts", "shop.test/accounts/pay"] {
                assert_eq!(with(other, complete), Page::Unclear, "{other}");
            }
        }
        // Without an address the bar says nothing either way.
        for nothing in ["", "how to pay", "pay"] {
            assert_eq!(with(nothing, true), at(BANK));
            assert_eq!(with(nothing, false), Page::Unclear);
        }
        assert_eq!(
            Seen {
                complete: false,
                ..seen(&[BANK])
            }
            .page(),
            Page::Unclear
        );
    }

    #[test]
    fn the_bar_may_write_the_same_address_in_another_way() {
        for (bar, address) in [
            ("example.com", "http://EXAMPLE.com:80/"),
            (
                "example.com/a b".replace(' ', "%20").as_str(),
                "https://example.com/a%20b/",
            ),
            ("example.com/é", "https://example.com/%C3%A9"),
            ("bücher.test/x", "https://xn--bcher-kva.test/x"),
            ("edge://settings/profiles", "chrome://settings/profiles"),
            ("127.0.0.1:8080/x", "http://127.0.0.1:8080/x"),
        ] {
            assert_eq!(agrees(bar, address), Some(true), "{bar}");
        }
        assert_eq!(
            agrees("example.com:8080", "https://example.com/"),
            Some(false)
        );
        assert_eq!(
            agrees("bücher.test/y", "https://xn--bcher-kva.test/x"),
            Some(false)
        );
        assert_eq!(agrees("C:/a.html", "file:///C:/a.html"), None);
    }

    #[test]
    fn a_long_address_loses_its_fragment_then_its_query() {
        let long = "a".repeat(MAX_ADDRESS_UNITS);
        let page = "https://login.test/start";
        assert_eq!(
            seen(&[&format!("{page}?next=1#{long}")]).page(),
            at(&format!("{page}?next=1"))
        );
        assert_eq!(seen(&[&format!("{page}?{long}")]).page(), at(page));
        assert_eq!(seen(&[&format!("{page}?{long}#x")]).page(), at(page));
        assert_eq!(seen(&[&format!("{page}/{long}?x")]).page(), Page::Unclear);
        let whole = format!("{page}?{}", &long[units(page) + 1..]);
        assert_eq!(seen(&[&whole]).page(), at(&whole));
    }
}
