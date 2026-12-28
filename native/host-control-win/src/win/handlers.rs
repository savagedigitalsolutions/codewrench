//! Which programs Windows opens a kind of file or address with, as lower-case file names.

use std::path::Path;

use ::windows::Win32::Foundation::ERROR_SUCCESS;
use ::windows::Win32::UI::Shell::{
    ASSOC_FILTER_RECOMMENDED, ASSOCF, ASSOCF_INIT_IGNOREUNKNOWN, ASSOCF_IS_PROTOCOL, ASSOCF_NONE,
    ASSOCSTR, ASSOCSTR_APPID, ASSOCSTR_EXECUTABLE, AssocQueryStringW, IAssocHandler,
    IEnumAssocHandlers, SHAssocEnumHandlers, SHAssocEnumHandlersForProtocolByApplication,
};
use ::windows::core::{HSTRING, PWSTR, Result as WindowsResult};

use super::apps;
use crate::decide;

pub enum Kind {
    /// With its dot, such as `.txt`.
    File(String),
    /// `http` or `https`.
    Address(String),
}

impl Kind {
    pub fn of(target: &str, is_web: bool) -> Option<Kind> {
        if is_web {
            return Some(Kind::Address(target.split_once(':')?.0.to_lowercase()));
        }
        let kind = Path::new(target).extension()?.to_str()?;
        Some(Kind::File(format!(".{kind}")))
    }

    /// The program that is set for it. Nothing when none is, or when Windows does not say which.
    pub fn chosen(&self) -> Option<String> {
        // A packaged app is known by its id. Its program is the one that the package names.
        match self.ask(ASSOCSTR_APPID).filter(|id| id.contains('!')) {
            Some(id) => apps::packaged_program(&id),
            None => decide::program_of(&self.ask(ASSOCSTR_EXECUTABLE)?),
        }
    }

    fn ask(&self, about: ASSOCSTR) -> Option<String> {
        let (flags, kind): (ASSOCF, _) = match self {
            Kind::File(kind) => (ASSOCF_NONE, kind),
            Kind::Address(kind) => (ASSOCF_IS_PROTOCOL, kind),
        };
        let mut text = vec![0u16; 1_024];
        let mut length = text.len() as u32;
        let answer = unsafe {
            AssocQueryStringW(
                // Otherwise the "How do you want to open this?" window counts as an app.
                flags | ASSOCF_INIT_IGNOREUNKNOWN,
                about,
                &HSTRING::from(kind.as_str()),
                None,
                Some(PWSTR(text.as_mut_ptr())),
                &mut length,
            )
        };
        if answer != ERROR_SUCCESS.to_hresult() {
            return None;
        }
        let end = text.iter().position(|unit| *unit == 0)?;
        String::from_utf16(&text[..end]).ok()
    }

    /// Every program that Windows recommends for it, the one that is set included. Its longer list
    /// also holds apps that never asked for that kind, such as Notepad for a zip file.
    pub fn listed(&self) -> Vec<String> {
        let handlers = self.handlers().unwrap_or_default();
        let program = |handler: IAssocHandler| {
            let name = apps::owned(unsafe { handler.GetName() })?;
            if name.contains('!') {
                apps::packaged_program(&name)
            } else {
                decide::program_of(&name)
            }
        };
        handlers
            .into_iter()
            .filter_map(program)
            .chain(self.chosen())
            .collect()
    }

    fn handlers(&self) -> WindowsResult<Vec<IAssocHandler>> {
        let list: IEnumAssocHandlers = unsafe {
            match self {
                Kind::File(kind) => {
                    SHAssocEnumHandlers(&HSTRING::from(kind.as_str()), ASSOC_FILTER_RECOMMENDED)
                }
                Kind::Address(kind) => {
                    SHAssocEnumHandlersForProtocolByApplication(&HSTRING::from(kind.as_str()))
                }
            }
        }?;
        let mut handlers = Vec::new();
        loop {
            let mut next = [None];
            // The end of the list also answers with success, and no handler.
            unsafe { list.Next(&mut next, None) }?;
            let [Some(handler)] = next else {
                return Ok(handlers);
            };
            handlers.push(handler);
        }
    }
}
