//! What the helper tells about its own work, for the log of the desktop test. The app does not
//! read it. Only fixed words and numbers: never anything from the screen, nor what is typed.

use std::fmt::Display;
use std::io::{self, Write};

/// `about` is the operation. The test shows only the ones it knows. A closed stderr is no reason
/// to fail.
pub fn note(about: &str, what: impl Display) {
    let _ = writeln!(io::stderr(), "{about}: {what}");
}
