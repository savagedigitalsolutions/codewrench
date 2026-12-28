//! Smaller facts about an element that rules on the other side go by. Each is left out when it
//! is not known for certain: a guess would be taken for an answer.

use crate::hands::units;

/// The longest access key and the longest scheme the contract takes.
const MAX_UNITS: usize = 32;

/// Whether a menu was open, from asking before and after the window was read. One that opened or
/// closed meanwhile is neither.
pub fn menu_mode(before: Option<bool>, after: Option<bool>) -> Option<bool> {
    before.filter(|_| before == after)
}

/// The access key as the app gives it. One that is too long is left out, because half of it would
/// name other keys, and so is one with a line break or another control character in it.
pub fn access_key(given: &str) -> Option<String> {
    let key = given.trim_matches(|letter: char| letter.is_whitespace() || letter == '\u{feff}');
    let is_control =
        |letter: char| letter.is_control() || matches!(letter, '\u{2028}' | '\u{2029}');
    (!key.is_empty() && units(key) <= MAX_UNITS && !given.contains(is_control))
        .then(|| key.to_owned())
}

/// What a whole address starts with, in lower case and without the colon. Nothing after it is
/// ever passed on.
pub fn scheme_of(address: &str) -> Option<String> {
    let (scheme, _) = address.split_once(':')?;
    let mut letters = scheme.chars();
    let is_scheme = letters.next()?.is_ascii_alphabetic()
        && letters.all(|letter| letter.is_ascii_alphanumeric() || "+-.".contains(letter));
    (is_scheme && scheme.len() <= MAX_UNITS).then(|| scheme.to_ascii_lowercase())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_menu_is_told_only_when_both_readings_agree() {
        for (before, after, told) in [
            (Some(true), Some(true), Some(true)),
            (Some(false), Some(false), Some(false)),
            // It opened or closed while the window was read.
            (Some(false), Some(true), None),
            (Some(true), Some(false), None),
            // Windows did not say.
            (None, Some(true), None),
            (Some(true), None, None),
            (None, Some(false), None),
            (Some(false), None, None),
            (None, None, None),
        ] {
            assert_eq!(menu_mode(before, after), told, "{before:?} then {after:?}");
        }
    }

    #[test]
    fn an_access_key_is_given_as_it_is_or_not_at_all() {
        for (given, key) in [
            ("Alt+S", Some("Alt+S")),
            (" Alt, H, V ", Some("Alt, H, V")),
            ("s", Some("s")),
            ("", None),
            (" \u{feff} ", None),
            ("Alt+S\n", None),
            ("Alt+\tS", None),
            ("Alt+S\r\nSend", None),
            ("Alt+S\0", None),
            ("Alt+S\u{2028}Send", None),
        ] {
            assert_eq!(access_key(given).as_deref(), key, "{given:?}");
        }
        assert!(access_key(&"x".repeat(32)).is_some());
        assert_eq!(access_key(&"x".repeat(33)), None);
        // Seventeen characters, but two units each.
        assert_eq!(access_key(&"😀".repeat(17)), None);
    }

    #[test]
    fn only_the_scheme_of_an_address_is_kept() {
        for (address, scheme) in [
            ("https://example.com/a?b=c:d", Some("https")),
            ("MAILTO:ada@example.com", Some("mailto")),
            ("slack://open", Some("slack")),
            ("ms-settings:display", Some("ms-settings")),
            ("javascript:void(0)", Some("javascript")),
            ("", None),
            ("example.com/page", None),
            ("/a/b:c", None),
            (":nothing", None),
            ("1a:b", None),
            ("with space:b", None),
            ("ünicode:b", None),
        ] {
            assert_eq!(scheme_of(address).as_deref(), scheme, "{address:?}");
        }
        assert!(scheme_of(&format!("{}:x", "a".repeat(32))).is_some());
        assert_eq!(scheme_of(&format!("{}:x", "a".repeat(33))), None);
    }
}
