//! Starting an app, and opening a file, folder or web address, without a command line.

use std::collections::HashSet;
use std::fs;
use std::path::Path;
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use ::windows::Win32::Foundation::{CloseHandle, ERROR_NO_ASSOCIATION};
use ::windows::Win32::Storage::FileSystem::{
    CreateFileW, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_HIDDEN, FILE_ATTRIBUTE_SYSTEM,
    FILE_FLAG_BACKUP_SEMANTICS, FILE_NAME_NORMALIZED, FILE_SHARE_DELETE, FILE_SHARE_READ,
    FILE_SHARE_WRITE, GetDriveTypeW, GetFileAttributesW, GetFinalPathNameByHandleW,
    INVALID_FILE_ATTRIBUTES, OPEN_EXISTING,
};
use ::windows::Win32::System::Com::{CLSCTX_LOCAL_SERVER, CoCreateInstance, CoTaskMemFree};
use ::windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS,
};
use ::windows::Win32::System::Threading::GetProcessId;
use ::windows::Win32::System::WindowsProgramming::DRIVE_REMOTE;
use ::windows::Win32::UI::Shell::{
    AO_NONE, ApplicationActivationManager, AssocIsDangerous, IApplicationActivationManager,
    IShellItem, SEE_MASK_FLAG_NO_UI, SEE_MASK_INVOKEIDLIST, SEE_MASK_NOASYNC,
    SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW, SHGetIDListFromObject, ShellExecuteExW,
};
use ::windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, SW_SHOWNORMAL};
use ::windows::core::{HSTRING, PCWSTR, Result as WindowsResult};

use super::apps::{Installed, Start, entries, program_path, unlisted, with_shell};
use super::handlers::Kind;
use super::windows;
use crate::bounded;
use crate::decide::{self, gave_up, not_found, outcome_unknown, stopped};
use crate::opening;
use crate::permit::Permit;
use crate::protocol::{App, ErrorCode, HelperError};

const START_LIMIT: Duration = Duration::from_millis(4_000);
/// A file that was only just written can take Windows more than two seconds to look at.
const FIND_LIMIT: Duration = Duration::from_millis(4_000);
/// How long an app may take to show a window. For a start all the limits together stay below the
/// ten seconds the caller waits. For an open the permit cuts the last one short.
const WINDOW_LIMIT: Duration = Duration::from_millis(5_000);
const OPEN_WINDOW_LIMIT: Duration = Duration::from_millis(3_000);
/// How long a new process is preferred over one that was running already.
const NEW_ONE_LIMIT: Duration = Duration::from_millis(1_200);

fn failed(message: &str) -> HelperError {
    HelperError::new(ErrorCode::InputFailed, message)
}

/// What an error from Windows means for something it was asked to start.
fn not_started(error: &::windows::core::Error, message: &str) -> HelperError {
    if decide::no_answer(error.code().0 as u32) {
        outcome_unknown(
            "Windows did not say whether that was started. Look at the screen before trying again.",
        )
    } else {
        failed(message)
    }
}

/// How to recognise the app that was started.
#[derive(Default)]
struct Signs {
    /// The process Windows said it started.
    pid: Option<u32>,
    /// The lower-case file name of its program.
    program: Option<String>,
    /// Where a small starter lives that leaves the window to another program next to it.
    folder: Option<String>,
    /// Its window belongs to Windows, so waiting for one is no use.
    without_window: bool,
}

pub fn launch(launch_id: String, permit: &Permit) -> Result<App, HelperError> {
    let before = window_pids();
    // Windows lets the process with the latest input put its new window in front.
    super::input::nothing();
    let worker = permit.clone();
    let signs = with_shell(START_LIMIT, move || {
        let entry = entries(|id, _| id == launch_id)
            .map_err(|_| unlisted())?
            .pop()
            .ok_or_else(|| not_found("No installed app has that id."))?;
        start(&entry, &worker)
    })
    .unwrap_or_else(|| Err(gave_up(permit)))?;
    let pid = wait_for(&signs, &before, WINDOW_LIMIT)
        .ok_or_else(|| {
            outcome_unknown(
                "The app was started, but showed no window in time. It may still appear, so look before starting it again.",
            )
        })?;
    started(pid, permit)
}

/// The app that something was started in or handed to, with its window in front: Windows leaves a
/// new window behind when it does not see the start as the person's own.
fn started(pid: u32, permit: &Permit) -> Result<App, HelperError> {
    let app = app(pid).map_err(|_| {
        outcome_unknown(
            "It was started, but in an app that runs as administrator, which cannot be controlled.",
        )
    })?;
    if windows::pid_of(unsafe { GetForegroundWindow() }) != pid
        && permit.holds()
        && let Some(window) = windows::app_windows()
            .into_iter()
            .find(|window| windows::pid_of(*window) == pid)
    {
        windows::bring_to_front(window);
    }
    Ok(app)
}

fn app(pid: u32) -> Result<App, HelperError> {
    if windows::is_elevated(pid) {
        return Err(HelperError::new(
            ErrorCode::ElevatedTarget,
            "The app runs as administrator.",
        ));
    }
    Ok(windows::app_of(pid))
}

fn start(entry: &Installed, permit: &Permit) -> Result<Signs, HelperError> {
    if entry.has_arguments {
        return Err(unsupported(
            "That entry starts its program with instructions of its own, so it is not started.",
        ));
    }
    if !permit.begin() {
        return Err(stopped());
    }
    let refused = |error| not_started(&error, "Windows did not start the app.");
    match &entry.start {
        Start::Packaged { owns_windows } => {
            let id = HSTRING::from(entry.app.launch_id.as_str());
            let pid = unsafe {
                CoCreateInstance::<_, IApplicationActivationManager>(
                    &ApplicationActivationManager,
                    None,
                    CLSCTX_LOCAL_SERVER,
                )
                .and_then(|manager| manager.ActivateApplication(&id, None, AO_NONE))
            }
            .map_err(refused)?;
            Ok(Signs {
                pid: Some(pid),
                program: Some(entry.program.clone()),
                without_window: !owns_windows,
                ..Default::default()
            })
        }
        Start::Shortcut { path } => {
            let pid = execute_item(&entry.item).map_err(refused)?;
            Ok(Signs {
                pid,
                program: Some(entry.program.clone()),
                folder: own_folder(path),
                ..Default::default()
            })
        }
    }
}

/// The folder of a program, unless it is one that Windows shares among many.
fn own_folder(program: &str) -> Option<String> {
    let folder = Path::new(program).parent()?.to_str()?.to_lowercase();
    let windows = std::env::var("windir").ok()?.to_lowercase();
    (!folder.is_empty() && !folder.starts_with(&windows)).then_some(folder + "\\")
}

/// Opens what `info` names and answers the process, when Windows says which it is.
fn execute(mut info: SHELLEXECUTEINFOW) -> WindowsResult<Option<u32>> {
    info.cbSize = size_of::<SHELLEXECUTEINFOW>() as u32;
    info.fMask |= SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI;
    info.nShow = SW_SHOWNORMAL.0;
    unsafe {
        ShellExecuteExW(&mut info)?;
        if info.hProcess.is_invalid() {
            return Ok(None);
        }
        let pid = GetProcessId(info.hProcess);
        let _ = CloseHandle(info.hProcess);
        Ok((pid != 0).then_some(pid))
    }
}

fn execute_item(item: &IShellItem) -> WindowsResult<Option<u32>> {
    let list = unsafe { SHGetIDListFromObject(item) }?;
    let result = execute(SHELLEXECUTEINFOW {
        fMask: SEE_MASK_INVOKEIDLIST,
        lpIDList: list.cast(),
        ..Default::default()
    });
    unsafe { CoTaskMemFree(Some(list.cast_const().cast())) };
    result
}

fn window_pids() -> HashSet<u32> {
    windows::app_windows()
        .into_iter()
        .map(windows::pid_of)
        .collect()
}

/// The running processes of `program`, a lower-case file name.
fn processes_of(program: &str) -> Vec<u32> {
    let mut found = Vec::new();
    unsafe {
        let Ok(list) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else {
            return found;
        };
        let mut entry = PROCESSENTRY32W {
            dwSize: size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut more = Process32FirstW(list, &mut entry).is_ok();
        while more {
            let name = &entry.szExeFile;
            let end = name
                .iter()
                .position(|unit| *unit == 0)
                .unwrap_or(name.len());
            if String::from_utf16_lossy(&name[..end]).to_lowercase() == program {
                found.push(entry.th32ProcessID);
            }
            more = Process32NextW(list, &mut entry).is_ok();
        }
        let _ = CloseHandle(list);
    }
    found
}

/// The process of the app that was started: the one with its window, or else the one running.
fn wait_for(signs: &Signs, before: &HashSet<u32>, limit: Duration) -> Option<u32> {
    let begun = Instant::now();
    let running = || signs.pid.filter(|pid| windows::is_running(*pid));
    if signs.without_window && running().is_some() {
        return running();
    }
    let is_it = |pid: u32| {
        signs.pid == Some(pid) || signs.program.as_deref() == Some(&*windows::app_id_of(pid))
    };
    loop {
        let front = windows::pid_of(unsafe { GetForegroundWindow() });
        let pids: Vec<u32> = windows::app_windows()
            .into_iter()
            .map(windows::pid_of)
            .collect();
        let is_sure = |pid: &&u32| signs.pid == Some(**pid) || !before.contains(pid);
        if let Some(pid) = pids.iter().filter(is_sure).find(|pid| is_it(**pid)) {
            return Some(*pid);
        }
        if begun.elapsed() >= NEW_ONE_LIMIT {
            let new_one = |pid: &&u32| !before.contains(pid) || **pid == front;
            let beside = |pid: &&u32| {
                signs.folder.as_ref().is_some_and(|folder| {
                    windows::image_path(**pid)
                        .is_some_and(|path| path.to_lowercase().starts_with(folder))
                })
            };
            // `pids` is in front-to-back order, so of several the one in use comes first.
            let found = pids
                .iter()
                .find(|pid| is_it(**pid))
                .or_else(|| pids.iter().filter(new_one).find(beside));
            if let Some(pid) = found {
                return Some(*pid);
            }
        }
        if begun.elapsed() >= limit {
            // Some show no window of their own, as a console program inside Windows Terminal.
            return running().or_else(|| {
                signs
                    .program
                    .as_deref()
                    .and_then(|program| processes_of(program).pop())
            });
        }
        thread::sleep(Duration::from_millis(60));
    }
}

/// Opens a file, a folder or a web address, in `app_id` when given and otherwise in whatever the
/// person has chosen for it. Answers the app, when it can be told which one it is.
pub fn open(
    target: String,
    app_id: Option<String>,
    permit: &Permit,
) -> Result<Option<App>, HelperError> {
    let is_web = decide::is_web_address(&target);
    // Before anything looks at the path, as looking is enough to reach another computer.
    if !is_web && !opening::is_drive_path(&target) {
        return Err(HelperError::new(
            ErrorCode::InvalidRequest,
            "Only a full path on a drive of this computer or an http address can be opened.",
        ));
    }
    let app_id = app_id.map(|id| id.to_lowercase());
    let target = if is_web {
        target
    } else {
        // A disk that is asleep or gone can take long to say so.
        bounded::within(FIND_LIMIT, move || checked_path(target))
            .unwrap_or_else(|| Err(gave_up(permit)))?
    };
    let before = window_pids();
    let signs = match app_id {
        Some(app_id) => open_in(&target, is_web, app_id, permit)?,
        None => {
            let worker = permit.clone();
            with_shell(START_LIMIT, move || open_as_chosen(target, is_web, &worker))
                .unwrap_or_else(|| Err(gave_up(permit)))?
        }
    };
    // It is open by now, so the answer has to arrive while the app still waits for one.
    let left = permit.until().saturating_duration_since(Instant::now());
    wait_for(&signs, &before, OPEN_WINDOW_LIMIT.min(left))
        .map(|pid| started(pid, permit))
        .transpose()
}

fn unsupported(message: &str) -> HelperError {
    HelperError::new(ErrorCode::Unsupported, message)
}

fn is_folder(target: &str, is_web: bool) -> bool {
    // `checked_path` ends every folder this way.
    !is_web && target.ends_with('\\')
}

/// Opens the target in the app the person has chosen for its kind.
fn open_as_chosen(target: String, is_web: bool, permit: &Permit) -> Result<Signs, HelperError> {
    let program = if is_folder(&target, is_web) {
        Some("explorer.exe".into())
    } else {
        let program = Kind::of(&target, is_web).and_then(|kind| kind.chosen());
        opening::judge_chosen(program.as_deref())?;
        program
    };
    if !permit.begin() {
        return Err(stopped());
    }
    super::input::nothing();
    let file = HSTRING::from(target);
    execute(SHELLEXECUTEINFOW {
        lpFile: PCWSTR(file.as_ptr()),
        ..Default::default()
    })
    .map(|pid| Signs {
        pid,
        program,
        ..Default::default()
    })
    .map_err(|error| {
        if error.code() == ERROR_NO_ASSOCIATION.to_hresult() {
            unsupported("No app is set to open that.")
        } else {
            not_started(&error, "Windows did not open that.")
        }
    })
}

fn is_local(drive: &str) -> bool {
    let root = HSTRING::from(format!("{drive}\\"));
    unsafe { GetDriveTypeW(&root) != DRIVE_REMOTE }
}

/// Where the link at `path` leads. Nothing for anything else, such as a file that OneDrive keeps.
fn link_at(path: &str) -> Option<String> {
    let target = fs::read_link(path).ok()?;
    Some(target.to_string_lossy().into_owned())
}

/// The path of what is really there: links followed, short names such as `SETUP~1.EXE` written out.
fn final_path(path: &str) -> Option<String> {
    let mut buffer = vec![0u16; 32_768];
    let length = unsafe {
        // Without any access: neither the content is read nor a file fetched from the cloud.
        let file = CreateFileW(
            &HSTRING::from(path),
            0,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            None,
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS,
            None,
        )
        .ok()?;
        let length = GetFinalPathNameByHandleW(file, &mut buffer, FILE_NAME_NORMALIZED);
        let _ = CloseHandle(file);
        length as usize
    };
    let path = String::from_utf16(buffer.get(..length)?).ok()?;
    // What is left of `\\?\UNC\server` is no path on a drive.
    Some(path.strip_prefix("\\\\?\\")?.to_owned()).filter(|path| opening::is_drive_path(path))
}

/// The attributes of something the person can see.
fn visible(path: &str) -> Result<u32, HelperError> {
    let attributes = unsafe { GetFileAttributesW(&HSTRING::from(path)) };
    if attributes == INVALID_FILE_ATTRIBUTES {
        return Err(not_found("There is nothing at that path."));
    }
    // Windows marks the root of every drive as hidden.
    let is_root = Path::new(path).parent().is_none();
    if !is_root && attributes & (FILE_ATTRIBUTE_HIDDEN.0 | FILE_ATTRIBUTE_SYSTEM.0) != 0 {
        return Err(unsupported("Hidden and system files are not opened."));
    }
    Ok(attributes)
}

/// The full path, when it is of something that is shown rather than run. The caller judges a
/// target too, but cannot see that a drive is another computer's, that Windows hides the file, or
/// where a link or a short name leads.
fn checked_path(path: String) -> Result<String, HelperError> {
    let runs = || unsupported("Programs, scripts and shortcuts are not opened.");
    let elsewhere = || unsupported("Only what is on this computer's own drives is opened.");
    let path = opening::as_windows_reads(&path).ok_or_else(|| {
        HelperError::new(
            ErrorCode::InvalidRequest,
            "A path with a part made of dots is not opened. Give the full path.",
        )
    })?;
    if opening::runs(&path) {
        return Err(runs());
    }
    // Before Windows follows any link, as looking is enough to reach another computer.
    if !opening::stays_here(&path, &is_local, &link_at) {
        return Err(elsewhere());
    }
    visible(&path)?;
    let path = final_path(&path)
        .filter(|path| is_local(&path[..2]))
        .ok_or_else(elsewhere)?;
    // A name that really ends in a dot is one that Windows would open something else for.
    if opening::runs(&path) || opening::as_windows_reads(&path).as_ref() != Some(&path) {
        return Err(runs());
    }
    if visible(&path)? & FILE_ATTRIBUTE_DIRECTORY.0 != 0 {
        // Without the last stroke Windows may start `name.exe` next to the folder `name`.
        let is_closed = path.ends_with('\\');
        return Ok(if is_closed { path } else { path + "\\" });
    }
    match Path::new(&path).extension().and_then(|kind| kind.to_str()) {
        // What Windows itself holds for a program or a script, on this computer.
        Some(kind) if unsafe { AssocIsDangerous(&HSTRING::from(format!(".{kind}"))) }.as_bool() => {
            Err(runs())
        }
        // Windows, or the app that is given it, would look for `name.exe` in its place.
        None => Err(unsupported(
            "Windows does not say what kind of file that is.",
        )),
        _ => Ok(path),
    }
}

/// Starts the app's program with the target as its one argument, as "Open with" does. For a file or
/// an address it has to be an app that Windows offers there too. Windows keeps no such list for
/// folders.
fn open_in(
    target: &str,
    is_web: bool,
    app_id: String,
    permit: &Permit,
) -> Result<Signs, HelperError> {
    let listed = if is_folder(target, is_web) {
        Some(vec![app_id.clone()])
    } else {
        let kind = Kind::of(target, is_web);
        with_shell(START_LIMIT, move || {
            kind.map(|kind| kind.listed()).unwrap_or_default()
        })
    };
    opening::judge_named(&app_id, listed.as_deref())?;
    let running = windows::activation_windows()
        .unwrap_or_default()
        .into_iter()
        .map(windows::pid_of)
        .find(|pid| windows::app_id_of(*pid) == app_id);
    let program = match running {
        Some(pid) => {
            app(pid)?;
            windows::image_path(pid)
        }
        None => {
            let wanted = app_id.clone();
            with_shell(START_LIMIT, move || program_path(&wanted)).flatten()
        }
    }
    .filter(|program| opening::is_drive_path(program))
    .ok_or_else(|| not_found("No app with that id is open or installed."))?;
    if !permit.begin() {
        return Err(stopped());
    }
    super::input::nothing();
    let child = Command::new(program)
        .arg(target)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| failed("The app did not open that."))?;
    Ok(Signs {
        pid: Some(child.id()),
        program: Some(app_id),
        ..Default::default()
    })
}
