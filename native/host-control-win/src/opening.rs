//! What `openTarget` refuses by name alone, before any file is looked at. The controller has rules
//! of its own; these hold without it.

use crate::decide::file_name;
use crate::protocol::{ErrorCode, HelperError};

/// Kinds of file that Windows runs, installs, mounts or takes settings from when they are opened,
/// scripts whose usual app runs them, and documents that are made to carry macros or can without
/// their name saying so. The old `doc`, `xls` and `ppt` can too, but are allowed. Pages (`html`,
/// `svg`) are not among them: a browser gives a file the same limits as a web address.
const RUNNABLE: &str = " \
    exe com scr pif cpl msc msi msp mst msu msix msixbundle appx appxbundle appinstaller \
    appref-ms application gadget bat cmd ps1 psm1 psd1 ps1xml psc1 vb vbs vbe js jse ws wsf wsh \
    wsc sct hta ahk au3 jar jnlp dll ocx sys drv lnk url website scf library-ms search-ms \
    searchconnector-ms settingcontent-ms reg inf ins isp chm hlp cab diagcab diagcfg diagpkg \
    theme themepack deskthemepack iso img vhd vhdx rdp xll wll command tool sh bash zsh fish csh \
    app scpt scptd applescript workflow action shortcut webloc inetloc fileloc terminal dylib so \
    py pyc pyo pyd pyw pyz pyzw rb rbw pl php tcl desktop dmg wsb \
    docm dotm xlsb xlsm xltm xlam xla xlm pptm ppsm potm ppam ppa sldm slk iqy oqy dqy rqy \
    accda accdb accde accdr ade mde mam ";

/// Programs that run or install what they are given, or change the system with it, by name
/// without a version number.
const RUNS_OTHERS: &str = " \
    cmd command powershell powershell_ise pwsh windowsterminal wt conhost openconsole wsl bash sh \
    explorer zsh mintty git-bash git-cmd alacritty wezterm wezterm-gui putty kitty plink hyper tabby warp \
    rundll regsvr control msiexec wscript cscript mshta forfiles pcalua hh mmc cmstp installutil \
    msbuild bitsadmin certutil schtasks at sc net netsh reg regini regedt regedit credwiz \
    rekeywiz mstsc msconfig bcdedit diskpart format shutdown runas dism update ftp curl ssh wmic \
    java javaw javaws python pythonw py pyw pypy pypyw ipython node deno bun electron nw ruby \
    rubyw jruby perl wperl php php-cgi php-win lua luaw luajit wlua tclsh wish expect rscript \
    rterm rgui julia dotnet dotnet-script csi fsi groovy scala kotlin racket guile sbcl ghci \
    runghc escript erl werl elixir iex go cargo nu elvish xonsh busybox tcc osascript \
    openwith dllhost windowssandbox vmconnect ";

/// Links that lead to each other never end.
const MAX_LINKS: usize = 16;

fn listed(list: &str, word: &str) -> bool {
    !word.is_empty() && list.split_whitespace().any(|entry| entry == word)
}

/// An absolute path on a drive. Nothing else, as looking at `\\server\share` already sends the
/// owner's Windows sign-in to that server, and `\\?\` and `\\.\` reach devices.
pub fn is_drive_path(target: &str) -> bool {
    matches!(target.as_bytes(), [drive, b':', b'\\' | b'/', ..] if drive.is_ascii_alphabetic())
}

/// The path without the dots and spaces that Windows drops at the end of a name. Nothing when a
/// part of it is only dots, which stands for another folder.
pub fn as_windows_reads(path: &str) -> Option<String> {
    const SEPARATORS: [char; 2] = ['\\', '/'];
    const DROPPED: [char; 2] = ['.', ' '];
    let is_dots = |part: &str| !part.is_empty() && part.trim_end_matches(DROPPED).is_empty();
    if path.split(SEPARATORS).any(is_dots) {
        return None;
    }
    let names = path.trim_end_matches(SEPARATORS);
    let separators = &path[names.len()..];
    Some(format!("{}{separators}", names.trim_end_matches(DROPPED)))
}

/// Whether following `path` stays on this computer's own drives, going by what each link on the
/// way says before anything follows it. `link` answers where a link leads.
pub fn stays_here(
    path: &str,
    is_local: &dyn Fn(&str) -> bool,
    link: &dyn Fn(&str) -> Option<String>,
) -> bool {
    let mut path = path.replace('/', "\\");
    for _ in 0..MAX_LINKS {
        if !is_drive_path(&path) || !is_local(&path[..2]) {
            return false;
        }
        let Some((folder, target, rest)) = first_link(&path, link) else {
            return true;
        };
        let Some(next) = led_to(&folder, &target) else {
            return false;
        };
        path = format!("{next}\\{rest}");
    }
    false
}

/// The first link on the way along `path`: the folder it is in, where it leads and what follows it.
fn first_link(
    path: &str,
    link: &dyn Fn(&str) -> Option<String>,
) -> Option<(String, String, String)> {
    let mut folder = path[..2].to_owned();
    let mut parts = path[3..].split('\\').filter(|part| !part.is_empty());
    while let Some(part) = parts.next() {
        let at = format!("{folder}\\{part}");
        if let Some(target) = link(&at) {
            return Some((folder, target, parts.collect::<Vec<_>>().join("\\")));
        }
        folder = at;
    }
    None
}

/// The path on a drive that a link in `folder` leads to. Nothing when it leads anywhere else.
fn led_to(folder: &str, target: &str) -> Option<String> {
    let target = target.replace('/', "\\");
    let plain = target
        .strip_prefix("\\\\?\\")
        .or_else(|| target.strip_prefix("\\??\\"));
    let (base, target) = if is_drive_path(plain.unwrap_or(&target)) {
        plain.unwrap_or(&target).split_at(2)
    } else if plain.is_some()
        || target.is_empty()
        || target.starts_with("\\\\")
        || target.contains(':')
    {
        return None;
    } else if target.starts_with('\\') {
        (&folder[..2], target.as_str())
    } else {
        (folder, target.as_str())
    };
    let mut parts: Vec<&str> = base.split('\\').collect();
    for part in target.split('\\') {
        match part {
            "" | "." => {}
            // The first part is the drive.
            ".." if parts.len() == 1 => {}
            ".." => drop(parts.pop()),
            _ => parts.push(part),
        }
    }
    Some(parts.join("\\"))
}

/// Whether opening the file would run it, or change the system, rather than show it.
pub fn runs(path: &str) -> bool {
    // Windows drops dots and spaces at the end of a name.
    let path = path.trim_end_matches(['.', ' ', '\\', '/']);
    // A colon after the drive's names a second stream of the file.
    if path.chars().skip(2).any(|character| character == ':') {
        return true;
    }
    let Some((_, kind)) = file_name(path).rsplit_once('.') else {
        return false;
    };
    // `name.{class id}` stands for whatever the class does.
    kind.starts_with('{') || listed(RUNNABLE, kind.to_lowercase().trim())
}

/// Whether the app runs or installs what it is given instead of showing it, or is not a program.
pub fn runs_what_it_opens(app_id: &str) -> bool {
    let app_id = app_id.to_lowercase();
    let Some(name) = app_id.strip_suffix(".exe") else {
        return true;
    };
    let plain = name.trim_end_matches(|last: char| last.is_ascii_digit() || last == '.');
    name.is_empty() || plain.starts_with("autohotkey") || listed(RUNS_OTHERS, plain)
}

/// Whether Windows may open a file or address with the program that is set for its kind. Without
/// a known program nobody can say what opening it would do.
pub fn judge_chosen(program: Option<&str>) -> Result<(), HelperError> {
    let refused = |message| Err(HelperError::new(ErrorCode::Unsupported, message));
    match program {
        None | Some("openwith.exe") => refused("No app that is known is set to open that."),
        Some(program) if runs_what_it_opens(program) => {
            refused("The app that is set to open that would run it, so it is not opened.")
        }
        Some(_) => Ok(()),
    }
}

/// Whether `app_id` may be given something that Windows opens with one of `listed`, which is nothing
/// when Windows did not answer in time.
pub fn judge_named(app_id: &str, listed: Option<&[String]>) -> Result<(), HelperError> {
    if runs_what_it_opens(app_id) {
        return Err(HelperError::new(
            ErrorCode::Unsupported,
            "That app runs what it is given, so nothing is opened in it.",
        ));
    }
    let listed = listed.ok_or_else(|| {
        HelperError::new(
            ErrorCode::InputFailed,
            "Windows did not say in time which apps open that. Nothing was opened.",
        )
    })?;
    if !listed.iter().any(|program| program == app_id) {
        return Err(HelperError::new(
            ErrorCode::Unsupported,
            "Windows does not list that app for this kind of file or address.",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_paths_on_a_drive_are_opened() {
        for path in ["C:\\Users\\a.txt", "d:/a b.txt", "C:\\"] {
            assert!(is_drive_path(path), "{path}");
        }
        for path in [
            "\\\\server\\share\\a.txt",
            "\\\\server@SSL\\DavWWWRoot\\a.txt",
            "\\\\10.0.0.1\\share",
            "//server/share/a.txt",
            "/\\server\\share",
            "\\/server/share",
            "\\\\?\\C:\\a.txt",
            "\\\\?\\UNC\\server\\share\\a.txt",
            "//?/C:/a.txt",
            "\\\\.\\pipe\\a",
            "\\\\.\\C:\\a.txt",
            "\\??\\C:\\a.txt",
            " \\\\server\\share\\a.txt",
            "a.txt",
            "C:a.txt",
            "C:",
            "/etc",
            "\\a",
            "",
        ] {
            assert!(!is_drive_path(path), "{path}");
        }
    }

    #[test]
    fn programs_scripts_and_shortcuts_are_not_opened() {
        for name in [
            "a.exe",
            "a.COM",
            "a.bat",
            "a.cmd",
            "a.ps1",
            "a.vbs",
            "a.js",
            "a.jse",
            "a.wsf",
            "a.msi",
            "a.lnk",
            "a.url",
            "a.hta",
            "a.scr",
            "a.pif",
            "a.cpl",
            "a.msc",
            "a.reg",
            "a.jar",
            "a.py",
            "a.chm",
            "a.appref-ms",
            "a.settingcontent-ms",
            "a.iso",
            "a.img",
            "a.vhd",
            "a.VHDX",
            "a.rdp",
            "a.pyzw",
            "a.pyo",
            "a.rbw",
            "a.tcl",
            "a.wsb",
            "a.docm",
            "a.dotm",
            "a.xlsb",
            "a.XLSM",
            "a.accdb",
            "a.xltm",
            "a.xlam",
            "a.pptm",
            "a.ppsm",
            "a.potm",
            "a.ppam",
            "a.sldm",
            "a.txt.exe",
            "a.exe.",
            "a.exe ",
            "a.exe. .",
            "a.exe/",
            "a.txt:b.exe",
            "a.txt:b",
            "a.exe::$DATA",
            "a.{21ec2020-3aea-1069-a2dd-08002b30309d}",
        ] {
            assert!(runs(&format!("C:\\x\\{name}")), "{name}");
        }
        for name in [
            "a.txt",
            "a.pdf",
            "a.doc",
            "a.xls",
            "a.ppt",
            "a.docx",
            "a.xlsx",
            "a.pptx",
            "a.html",
            "a.htm",
            "a.xhtml",
            "a.svg",
            "photo.jpg",
            "a.exe.txt",
            "exe",
            "Folder",
            "Folder\\",
            "v1.2",
        ] {
            assert!(!runs(&format!("C:\\x.exe\\{name}")), "{name}");
        }
        assert!(!runs("C:\\"));
    }

    #[test]
    fn nothing_is_opened_with_an_app_that_would_run_it() {
        for app in [
            "cmd.exe",
            "powershell.exe",
            "PowerShell.EXE",
            "pwsh.exe",
            "wscript.exe",
            "cscript.exe",
            "mshta.exe",
            "rundll32.exe",
            "python.exe",
            "python3.12.exe",
            "pythonw.exe",
            "node.exe",
            "windowsterminal.exe",
            "wt.exe",
            "bash.exe",
            "wsl.exe",
            "msiexec.exe",
            "regedit.exe",
            "autohotkey64.exe",
            "autohotkeyu32.exe",
            "pypy.exe",
            "pypy3.exe",
            "lua.exe",
            "lua5.4.exe",
            "luajit.exe",
            "tclsh86.exe",
            "wish.exe",
            "rscript.exe",
            "dotnet.exe",
            "electron.exe",
            "a.bat",
            "a.lnk",
            "explorer.exe",
            "Explorer.EXE",
            "cmd",
            "",
        ] {
            assert!(runs_what_it_opens(app), "{app}");
        }
        for app in ["notepad.exe", "Comet.exe", "msedge.exe", "7zfm.exe"] {
            assert!(!runs_what_it_opens(app), "{app}");
        }
    }

    #[test]
    fn a_path_is_judged_the_way_windows_reads_it() {
        for (path, read) in [
            ("C:\\a.txt", "C:\\a.txt"),
            ("C:\\a.exe. .", "C:\\a.exe"),
            ("C:\\a.txt ", "C:\\a.txt"),
            ("C:\\run.bat .\\", "C:\\run.bat\\"),
            ("C:/x/a..", "C:/x/a"),
            ("C:\\", "C:\\"),
            ("C:\\v1.2\\b", "C:\\v1.2\\b"),
        ] {
            assert_eq!(as_windows_reads(path).as_deref(), Some(read), "{path}");
        }
        for path in [
            "C:\\x\\..",
            "C:\\x\\. .",
            "C:\\x\\..\\a.txt",
            "C:\\.\\a",
            "C:\\ ",
        ] {
            assert_eq!(as_windows_reads(path), None, "{path}");
        }
    }

    #[test]
    fn links_are_followed_only_on_this_computers_own_drives() {
        let looked_at = std::cell::RefCell::new(Vec::new());
        let stays = |path: &str| {
            looked_at.borrow_mut().clear();
            stays_here(path, &|drive| !drive.eq_ignore_ascii_case("n:"), &|at| {
                looked_at.borrow_mut().push(at.to_owned());
                let target = match at {
                    "C:\\local" => "\\\\?\\D:\\data",
                    "C:\\beside" => "..\\plain",
                    "C:\\deep\\up" => "..\\share",
                    "C:\\rooted" => "\\plain",
                    "C:\\share" => "\\\\server\\share",
                    "C:\\unc" => "\\\\?\\UNC\\server\\share",
                    "C:\\mapped" => "N:\\work",
                    "C:\\volume" => "\\\\?\\Volume{1}\\",
                    "C:\\twice" => "C:\\share",
                    "C:\\loop" => "C:\\loop",
                    "C:\\none" => "",
                    _ => return None,
                };
                Some(target.to_owned())
            })
        };
        for path in [
            "C:\\",
            "C:\\a\\b.txt",
            "C:/a/b.txt",
            "C:\\local\\a.txt",
            "C:\\beside\\a.txt",
            "C:\\rooted\\a.txt",
        ] {
            assert!(stays(path), "{path}");
        }
        for path in [
            "N:\\a.txt",
            "\\\\server\\a.txt",
            "C:\\share\\a.txt",
            "C:\\deep\\up\\a.txt",
            "C:\\unc",
            "C:\\mapped\\a.txt",
            "C:\\volume\\a.txt",
            "C:\\twice\\a.txt",
            "C:\\loop\\a.txt",
            "C:\\none\\a.txt",
        ] {
            assert!(!stays(path), "{path}");
        }
        // Nothing beyond the link is looked at, as looking would already reach the other computer.
        assert!(!stays("C:\\share\\folder\\a.txt"));
        assert_eq!(*looked_at.borrow(), ["C:\\share"]);
    }

    #[test]
    fn windows_opens_nothing_with_an_unknown_app_or_one_that_would_run_it() {
        for app in ["msedge.exe", "notepad.exe", "photos.exe"] {
            assert!(judge_chosen(Some(app)).is_ok(), "{app}");
        }
        for app in [
            None,
            Some("openwith.exe"),
            Some("cmd.exe"),
            Some("python.exe"),
            Some("wrapper.bat"),
        ] {
            let error = judge_chosen(app).unwrap_err();
            assert_eq!(error.code, ErrorCode::Unsupported, "{app:?}");
        }
    }

    #[test]
    fn a_named_app_must_be_one_that_windows_lists() {
        let listed = ["notepad.exe".to_owned(), "python.exe".to_owned()];
        assert!(judge_named("notepad.exe", Some(&listed)).is_ok());
        for app in ["python.exe", "unknown.exe", ""] {
            assert_eq!(
                judge_named(app, Some(&listed)).unwrap_err().code,
                ErrorCode::Unsupported
            );
        }
        assert!(judge_named("notepad.exe", Some(&[])).is_err());
    }

    #[test]
    fn a_list_that_did_not_come_in_time_is_not_an_app_that_is_not_listed() {
        let late = judge_named("notepad.exe", None).unwrap_err();
        let unlisted = judge_named("notepad.exe", Some(&[])).unwrap_err();
        assert_eq!(late.code, ErrorCode::InputFailed);
        assert_eq!(unlisted.code, ErrorCode::Unsupported);
        assert!(late.message.contains("in time"));
        // What is refused by its name alone needs no list.
        let refused = judge_named("python.exe", None).unwrap_err();
        assert_eq!(refused.code, ErrorCode::Unsupported);
    }
}
