//! What is installed: the apps of the Start menu, as Windows' own AppsFolder lists them.

use std::fs;
use std::path::PathBuf;
use std::time::Duration;

use ::windows::Win32::Foundation::{ERROR_SUCCESS, PROPERTYKEY};
use ::windows::Win32::Storage::EnhancedStorage::{
    PKEY_Link_Arguments, PKEY_Link_TargetParsingPath,
};
use ::windows::Win32::Storage::FileSystem::{FILE_FLAGS_AND_ATTRIBUTES, GetLongPathNameW};
use ::windows::Win32::Storage::Packaging::Appx::{
    GetPackagePathByFullName, GetPackagesByPackageFamily,
};
use ::windows::Win32::System::Com::{
    COINIT_APARTMENTTHREADED, CoInitializeEx, CoTaskMemFree, CoUninitialize,
};
use ::windows::Win32::UI::Shell::{
    BHID_EnumItems, FOLDERID_AppsFolder, IEnumShellItems, IShellItem, IShellItem2, KF_FLAG_DEFAULT,
    SHGFI_EXETYPE, SHGetFileInfoW, SHGetKnownFolderItem, SIGDN, SIGDN_NORMALDISPLAY,
    SIGDN_PARENTRELATIVEPARSING,
};
use ::windows::core::{HSTRING, Interface, PWSTR, Result as WindowsResult};

use crate::bounded;
use crate::decide::{self, cut, name_matches};
use crate::hands::{InstalledApp, InstalledAppsResult, MAX_LAUNCH_ID_UNITS, MAX_NAME_UNITS, units};
use crate::opening;
use crate::protocol::{ErrorCode, HelperError};

const LIST_LIMIT: Duration = Duration::from_millis(8_000);
const MAX_APPS: usize = 500;
const MAX_APP_ID_UNITS: usize = 128;

/// One entry of the Start menu.
pub struct Installed {
    pub app: InstalledApp,
    pub item: IShellItem,
    /// What it starts, also when `app` does not say so.
    pub program: String,
    /// It hands its program instructions that the caller is not told of.
    pub has_arguments: bool,
    pub start: Start,
}

pub enum Start {
    Packaged {
        /// The process that `ActivateApplication` names is the app's own.
        owns_windows: bool,
    },
    Shortcut {
        /// The full path of the program it starts.
        path: String,
    },
}

/// Runs `work` where the shell's objects can be used, for at most `limit`.
pub fn with_shell<T: Send + 'static>(
    limit: Duration,
    work: impl FnOnce() -> T + Send + 'static,
) -> Option<T> {
    bounded::within(limit, move || {
        let ready = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.is_ok();
        let result = work();
        if ready {
            unsafe { CoUninitialize() };
        }
        result
    })
}

pub fn unlisted() -> HelperError {
    HelperError::new(
        ErrorCode::Unsupported,
        "Windows did not list the installed apps.",
    )
}

/// Takes over a string that Windows allocated.
pub fn owned(text: WindowsResult<PWSTR>) -> Option<String> {
    let text = text.ok().filter(|text| !text.is_null())?;
    let copy = unsafe { text.to_string() }.ok();
    unsafe { CoTaskMemFree(Some(text.0.cast())) };
    copy.filter(|copy| !copy.trim().is_empty())
}

fn display_name(item: &IShellItem, kind: SIGDN) -> Option<String> {
    owned(unsafe { item.GetDisplayName(kind) })
}

fn property(item: &IShellItem2, key: &PROPERTYKEY) -> Option<String> {
    owned(unsafe { item.GetString(key) })
}

fn items() -> WindowsResult<Vec<IShellItem>> {
    let folder: IShellItem =
        unsafe { SHGetKnownFolderItem(&FOLDERID_AppsFolder, KF_FLAG_DEFAULT, None) }?;
    let list: IEnumShellItems = unsafe { folder.BindToHandler(None, &BHID_EnumItems) }?;
    let mut items = Vec::new();
    loop {
        let mut next = [None];
        // The end of the list also answers with success, and no item.
        unsafe { list.Next(&mut next, None) }?;
        let [Some(item)] = next else {
            return Ok(items);
        };
        items.push(item);
    }
}

/// The entries whose launch id and name `wanted` accepts.
pub fn entries(wanted: impl Fn(&str, &str) -> bool) -> WindowsResult<Vec<Installed>> {
    let entry = |item| {
        let (launch_id, name) = names(&item)?;
        wanted(&launch_id, &name).then_some(())?;
        describe(item, launch_id, &name)
    };
    Ok(items()?.into_iter().filter_map(entry).collect())
}

/// The full path of the program of the installed app `app_id`. Only entries that lead to a program
/// of that name are looked at any further.
pub fn program_path(app_id: &str) -> Option<String> {
    items().ok()?.into_iter().find_map(|item| {
        let details: IShellItem2 = item.cast().ok()?;
        let target = property(&details, &PKEY_Link_TargetParsingPath)?;
        if decide::program_of(&expanded(&target)).as_deref() != Some(app_id) {
            return None;
        }
        let (launch_id, name) = names(&item)?;
        let entry = describe(item, launch_id, &name)?;
        match entry.start {
            Start::Shortcut { path } if entry.app.app_id.as_deref() == Some(app_id) => Some(path),
            _ => None,
        }
    })
}

/// The launch id and the name of an entry.
fn names(item: &IShellItem) -> Option<(String, String)> {
    let launch_id = display_name(item, SIGDN_PARENTRELATIVEPARSING)
        .filter(|id| units(id) <= MAX_LAUNCH_ID_UNITS)?;
    Some((launch_id, display_name(item, SIGDN_NORMALDISPLAY)?))
}

/// Nothing unless it is known what program the entry starts.
fn describe(item: IShellItem, launch_id: String, name: &str) -> Option<Installed> {
    let details: IShellItem2 = item.cast().ok()?;
    let (program, has_arguments, owns_windows, start) =
        match property(&details, &PKEY_Link_TargetParsingPath) {
            Some(target) => {
                // Looking at a program on another computer would sign the owner in there.
                let path = Some(expanded(&target)).filter(|path| opening::is_drive_path(path))?;
                let has_arguments = property(&details, &PKEY_Link_Arguments).is_some();
                // What opens the window of a console program differs from one computer to the next.
                let owns_windows = !has_arguments && has_own_windows(&path);
                let program = decide::program_of(&path)?;
                (
                    program,
                    has_arguments,
                    owns_windows,
                    Start::Shortcut { path },
                )
            }
            None => {
                let packaged = packaged(&launch_id)?;
                let owns_windows = packaged.owns_windows;
                let start = Start::Packaged { owns_windows };
                (packaged.program, false, owns_windows, start)
            }
        };
    if units(&program) > MAX_NAME_UNITS {
        return None;
    }
    let (app_id, told) = decide::told(&program, has_arguments, owns_windows);
    Some(Installed {
        app: InstalledApp {
            launch_id,
            name: cut(name.trim(), MAX_NAME_UNITS).to_owned(),
            app_id: app_id.filter(|id| units(id) <= MAX_APP_ID_UNITS),
            program: told,
        },
        item,
        program,
        has_arguments,
        start,
    })
}

/// The full path of a shortcut's target. Those of Windows itself start with a variable such as
/// `%windir%`, and old ones hold short names such as `PROGRA~1`, which hide what they start.
fn expanded(target: &str) -> String {
    let path = target
        .strip_prefix('%')
        .and_then(|rest| rest.split_once('%'))
        .and_then(|(name, rest)| Some(std::env::var(name).ok()? + rest))
        .unwrap_or_else(|| target.to_owned());
    long_name(path)
}

/// The path with the full names of its files and folders. Short ones such as `SETUP~1.EXE` hide
/// what a file is. Only a path on a drive is looked up.
fn long_name(path: String) -> String {
    if !path.contains('~') || !opening::is_drive_path(&path) {
        return path;
    }
    let mut buffer = vec![0u16; 1_024];
    let length = unsafe { GetLongPathNameW(&HSTRING::from(&path), Some(&mut buffer)) } as usize;
    match buffer.get(..length) {
        Some(long) if length > 0 => String::from_utf16_lossy(long),
        _ => path,
    }
}

/// Whether `path` is a program with windows, rather than one for the console.
fn has_own_windows(path: &str) -> bool {
    let kind = unsafe {
        SHGetFileInfoW(
            &HSTRING::from(path),
            FILE_FLAGS_AND_ATTRIBUTES(0),
            None,
            0,
            SHGFI_EXETYPE,
        )
    };
    // The high word is the Windows version it was made for, and zero for a console program.
    kind >> 16 != 0
}

/// The program of the packaged app `family!application`, as a lower-case file name.
pub fn packaged_program(app_user_model_id: &str) -> Option<String> {
    packaged(app_user_model_id).map(|packaged| packaged.program)
}

/// What the packaged app `family!application` runs.
fn packaged(launch_id: &str) -> Option<decide::PackagedProgram> {
    let (family, application) = launch_id.split_once('!')?;
    let manifest = package_folder(family)?.join("AppxManifest.xml");
    decide::packaged_program(&fs::read_to_string(manifest).ok()?, application)
}

fn package_folder(family: &str) -> Option<PathBuf> {
    let family = HSTRING::from(family);
    let (mut count, mut length) = (0u32, 0u32);
    unsafe {
        // The first call only answers how much room the names need.
        let _ = GetPackagesByPackageFamily(&family, &mut count, None, &mut length, None);
        if count == 0 || length == 0 {
            return None;
        }
        let mut names = vec![PWSTR::null(); count as usize];
        let mut buffer = vec![0u16; length as usize];
        let answer = GetPackagesByPackageFamily(
            &family,
            &mut count,
            Some(names.as_mut_ptr()),
            &mut length,
            Some(PWSTR(buffer.as_mut_ptr())),
        );
        if answer != ERROR_SUCCESS || count == 0 {
            return None;
        }
        let mut path = vec![0u16; 1_024];
        let mut length = path.len() as u32;
        let answer =
            GetPackagePathByFullName(names[0], &mut length, Some(PWSTR(path.as_mut_ptr())));
        if answer != ERROR_SUCCESS {
            return None;
        }
        let end = path.iter().position(|unit| *unit == 0)?;
        Some(PathBuf::from(String::from_utf16(&path[..end]).ok()?))
    }
}

pub fn installed(query: Option<String>) -> Result<InstalledAppsResult, HelperError> {
    let mut apps = with_shell(LIST_LIMIT, move || {
        entries(|_, name| name_matches(name, query.as_deref())).map(|entries| {
            entries
                .into_iter()
                .map(|entry| entry.app)
                .collect::<Vec<_>>()
        })
    })
    .and_then(Result::ok)
    .ok_or_else(unlisted)?;
    apps.sort_by_cached_key(|app| (app.name.to_lowercase(), app.launch_id.clone()));
    apps.dedup_by(|a, b| a.launch_id == b.launch_id);
    let truncated = apps.len() > MAX_APPS;
    apps.truncate(MAX_APPS);
    Ok(InstalledAppsResult { apps, truncated })
}
