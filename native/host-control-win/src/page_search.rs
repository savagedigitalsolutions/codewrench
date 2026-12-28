//! Whether the pages in a browser window may have a password field, from what a search found.

/// A page, or a frame inside one, that the browser lists.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Listed {
    /// Nothing when the browser did not answer.
    pub has_content: Option<bool>,
    /// It is a frame inside a page. That page has content: the frame. Only told of one without
    /// content, as it takes time to find out.
    pub is_frame: bool,
}

/// What a search of the pages in a window found.
#[derive(Debug)]
pub struct PageSearch {
    pub listed: Vec<Listed>,
    /// Whether one of them has a password field. Nothing when the browser did not answer.
    pub password: Option<bool>,
}

impl PageSearch {
    /// Whether no page has a password field, as far as the browser tells.
    ///
    /// A page without content is one that the browser has not described yet, and may well have
    /// one. A frame without content is ordinary, as for an ad, and can stay so.
    pub fn is_clear(&self) -> bool {
        let is_known = |page: &Listed| match page.has_content {
            Some(true) => true,
            Some(false) => page.is_frame,
            None => false,
        };
        !self.listed.is_empty() && self.listed.iter().all(is_known) && self.password == Some(false)
    }

    /// The same for when the keyboard is in a field that the browser has not named. That field can
    /// be in a frame without content, such as a sign-in that is still loading.
    pub fn is_clear_without_a_field(&self) -> bool {
        let has_content = |page: &Listed| page.has_content == Some(true);
        self.is_clear() && self.listed.iter().all(has_content)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A page, or a frame, with content.
    const PAGE: Listed = Listed {
        has_content: Some(true),
        is_frame: false,
    };
    const EMPTY_FRAME: Listed = Listed {
        has_content: Some(false),
        is_frame: true,
    };

    fn is_clear(listed: &[Listed], password: Option<bool>) -> bool {
        let listed = listed.to_vec();
        PageSearch { listed, password }.is_clear()
    }

    #[test]
    fn an_empty_frame_in_a_page_is_clear() {
        assert!(is_clear(&[PAGE, EMPTY_FRAME], Some(false)));
    }

    #[test]
    fn a_page_without_content_is_unclear() {
        let empty = Listed {
            has_content: Some(false),
            is_frame: false,
        };
        assert!(!is_clear(&[empty], Some(false)));
        // A second page in the window, such as a side panel, does not speak for it.
        assert!(!is_clear(&[PAGE, empty], Some(false)));
    }

    #[test]
    fn a_password_field_in_a_frame_is_not_clear() {
        assert!(!is_clear(&[PAGE, PAGE], Some(true)));
        assert!(!is_clear(&[PAGE, EMPTY_FRAME], Some(true)));
    }

    #[test]
    fn without_a_field_an_empty_frame_is_unclear() {
        let is_clear = |listed: &[Listed], password| {
            let listed = listed.to_vec();
            PageSearch { listed, password }.is_clear_without_a_field()
        };
        assert!(is_clear(&[PAGE, PAGE], Some(false)));
        assert!(!is_clear(&[PAGE, EMPTY_FRAME], Some(false)));
        assert!(!is_clear(&[PAGE], Some(true)));
        assert!(!is_clear(&[], Some(false)));
    }

    /// The limit of the search: nothing tells of a frame that the browser does not list yet. Only
    /// the pause and the check before each line are left there.
    #[test]
    fn a_frame_that_is_not_listed_goes_unseen() {
        assert!(is_clear(&[PAGE], Some(false)));
    }

    #[test]
    fn no_answer_is_unclear() {
        for is_frame in [false, true] {
            let silent = Listed {
                has_content: None,
                is_frame,
            };
            assert!(!is_clear(&[PAGE, silent], Some(false)));
        }
        assert!(!is_clear(&[PAGE], None));
        assert!(!is_clear(&[], Some(false)));
    }
}
