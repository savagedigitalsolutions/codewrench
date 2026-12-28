//! What a window shows, by name, and one of those elements again later.

use std::time::{Duration, Instant};

use ::windows::Win32::Foundation::{HWND, LPARAM};
use ::windows::Win32::UI::Accessibility::IUIAutomationElement;
use ::windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GA_ROOT, GW_OWNER, GetAncestor, GetClassNameW, GetWindow, IsIconic,
    IsWindowVisible,
};
use ::windows::core::BOOL;

use super::uia::{self, Automation, Found, Live};
use super::window_list::{self, WindowIds};
use super::windows;
use crate::around::{Around, Listing};
use crate::bounded::{self, Apart, Doing, Step};
use crate::decide::{self, Node, Snapshots, cut, silent_app, stale_element};
use crate::details;
use crate::hands::{Element, MAX_TITLE_UNITS, Role, Snapshot, Target};
use crate::note::note;
use crate::page::Page;
use crate::place::{self, Spot};
use crate::protocol::{ErrorCode, HelperError, Rect};

/// The whole window in one call. Past this it is read level by level instead.
const WHOLE_LIMIT: Duration = Duration::from_millis(2_500);
/// Reading level by level, and the values after either way.
const READ_LIMIT: Duration = Duration::from_millis(5_000);
/// All of one list. The app waits longer than this for it.
const LIST_LIMIT: Duration = Duration::from_millis(9_000);
/// The addresses of a page's links. Those not asked by then are listed without a scheme.
const LINKS_LIMIT: Duration = Duration::from_millis(1_000);
/// More than that for the link asked last. When it takes longer, no link gets a scheme.
const LAST_LINK: Duration = Duration::from_millis(250);
const ONE_LIMIT: Duration = Duration::from_millis(2_500);
pub const START: Step = Step {
    doing: "starting UI Automation",
    limit: Duration::from_millis(2_500),
};

/// One listed element, and the window its bounds are cut to.
#[derive(Clone)]
pub struct Listed {
    pub live: Live,
    pub window: isize,
    /// How large it was when it was listed.
    spot: Spot,
    /// On a web page, the names around it.
    around: Option<Around>,
    row: Option<Row>,
}

/// The row an element was listed in, and the names it had.
#[derive(Clone)]
struct Row {
    live: Live,
    names: Vec<String>,
}

pub struct Elements {
    automation: Option<Automation>,
    snapshots: Snapshots<Apart<Vec<Listed>>>,
}

/// A window's elements before the choice of which to list.
struct Read {
    nodes: Vec<Node>,
    listed: Vec<Listed>,
    address: Option<String>,
    /// A page was found but not listed, so its address was not asked for.
    left_out_page: bool,
    complete: bool,
}

impl Elements {
    pub fn new() -> Self {
        Elements {
            automation: None,
            snapshots: Snapshots::new(),
        }
    }

    /// Only a start that ended is kept, so after one that hung the next request starts anew.
    pub fn automation(&mut self) -> Result<Automation, HelperError> {
        if let Some(automation) = &self.automation {
            return Ok(automation.clone());
        }
        let automation = START.run(Automation::new)?.map_err(|_| {
            HelperError::new(
                ErrorCode::Unsupported,
                "UI Automation is not available on this computer.",
            )
        })?;
        self.automation = Some(automation.clone());
        Ok(automation)
    }

    pub fn list(
        &mut self,
        ids: &WindowIds,
        pid: u32,
        app_id: &str,
        window_id: Option<&str>,
        query: Option<&str>,
        max: usize,
    ) -> Result<Snapshot, HelperError> {
        let begun = Instant::now();
        windows::verify_process(pid, app_id)?;
        let window = match window_id {
            Some(id) => ids.find(id, pid)?,
            None => window_list::front_window(pid)?,
        }
        .0 as isize;
        let automation = self.automation()?;
        let query = query.map(str::to_owned);
        let left = LIST_LIMIT.saturating_sub(begun.elapsed());
        let (kept, snapshot) = bounded::in_steps(left, "asking the window", move |doing| {
            read_list(
                &automation,
                HWND(window as _),
                pid,
                query.as_deref(),
                max,
                doing,
            )
        })
        .inspect_err(|error| note("elements", &error.message))??;
        self.snapshots.retain(windows::is_running);
        Ok(Snapshot {
            snapshot: self.snapshots.keep(pid, Apart::new(kept)),
            ..snapshot
        })
    }

    /// The live element a ref stands for. Whether it is still there shows when it is read.
    pub fn find(&self, target: &Target) -> Result<Listed, HelperError> {
        windows::verify_process(target.pid, &target.app_id)?;
        let at = target
            .reference
            .strip_prefix('e')
            .and_then(|number| number.parse::<usize>().ok())
            .and_then(|number| number.checked_sub(1))
            .ok_or_else(stale_element)?;
        self.snapshots
            .find(&target.snapshot, target.pid)
            .and_then(|kept| kept.get(at))
            .cloned()
            .ok_or_else(stale_element)
    }

    pub fn read(&mut self, target: &Target) -> Result<Element, HelperError> {
        let listed = self.find(target)?;
        let automation = self.automation()?;
        let (pid, reference) = (target.pid, target.reference.clone());
        let until = Instant::now() + ONE_LIMIT;
        bounded::within(ONE_LIMIT, move || {
            let (_, node) = now(&automation, &listed, pid)?;
            in_place(&automation, &listed, until)?;
            Ok(node.alone(&reference))
        })
        .unwrap_or_else(|| Err(silent_app()))
    }
}

/// What the window shows, as a snapshot that has no id yet, and the elements it is about.
fn read_list(
    automation: &Automation,
    window: HWND,
    pid: u32,
    query: Option<&str>,
    max: usize,
    doing: &Doing,
) -> Result<(Vec<Listed>, Snapshot), HelperError> {
    if !uia::responds(window) {
        return Err(silent_app());
    }
    let menu_before = windows::menu_mode(window);
    let read = read_window(automation, window, pid, doing)?;
    doing.now("choosing what to list");
    let (chosen, left_out) = decide::list(&read.nodes, query, max);
    let rows = place::rows(&read.nodes);
    let (kept, mut elements): (Vec<Listed>, Vec<Element>) = chosen
        .into_iter()
        .map(|(at, element)| {
            let row = rows[at].map(|row| Row {
                live: read.listed[row].live.clone(),
                names: place::names_in(row, &read.nodes, &rows),
            });
            let listed = read.listed[at].clone();
            (Listed { row, ..listed }, element)
        })
        .unzip();
    doing.now("reading where its links lead");
    read_links(automation, &kept, &mut elements);
    let menu_mode = details::menu_mode(menu_before, windows::menu_mode(window));
    let snapshot = Snapshot {
        snapshot: String::new(),
        title: windows::title_of(window).map(|title| cut(&title, MAX_TITLE_UNITS).to_owned()),
        address: read.address.clone(),
        elements,
        truncated: left_out || !read.complete,
        menu_mode,
    };
    doing.now("letting go of what is not listed");
    drop(read);
    Ok((kept, snapshot))
}

/// The element as it is now, with its value unless it is a password field.
pub fn now(
    automation: &Automation,
    listed: &Listed,
    pid: u32,
) -> Result<(IUIAutomationElement, Node), HelperError> {
    let (element, mut node) = state(automation, listed, pid)?;
    node.value = automation.value(&element);
    node.link_scheme = listed.link_scheme(automation, &element);
    Ok((element, node))
}

impl Listed {
    pub fn is_in_page(&self) -> bool {
        self.around.is_some()
    }

    /// What kind of address it leads to when it is a link on a page. `element` is what it is now.
    /// A link of the browser itself, or of another app, need not have a whole address.
    pub fn link_scheme(
        &self,
        automation: &Automation,
        element: &IUIAutomationElement,
    ) -> Option<String> {
        self.is_in_page()
            .then(|| automation.link_scheme(element))
            .flatten()
    }
}

pub fn unread(error: &::windows::core::Error) -> HelperError {
    decide::unread_element(error.code().0 as u32)
}

/// The element as it is now, without asking for its value.
pub fn state(
    automation: &Automation,
    listed: &Listed,
    pid: u32,
) -> Result<(IUIAutomationElement, Node), HelperError> {
    let element = automation
        .refresh(listed.live.get())
        .map_err(|error| unread(&error))?;
    if uia::process(&element) != pid || !window_list::belongs(HWND(listed.window as _), pid) {
        return Err(stale_element());
    }
    let bounds = uia::bounds(&element);
    // Scrolled out of its window it has a place but no size.
    let shown = windows::frame_of(HWND(listed.window as _))
        .and_then(|frame| bounds.intersect(&frame))
        .unwrap_or(Rect {
            width: 0,
            height: 0,
            ..bounds
        });
    let node = uia::describe(&element, None, shown);
    Ok((element, node))
}

/// Refuses an element that is still there but now belongs to the contents of another row.
/// Answers what it is known by, for `still_in_place`. `until` is when whoever asks gives up.
pub fn in_place(
    automation: &Automation,
    listed: &Listed,
    until: Instant,
) -> Result<Signs, HelperError> {
    let signs = match &listed.around {
        None => Vec::new(),
        Some(around) => {
            let (page, element) = automation
                .page_until(until, listed.live.get())
                .map_err(|error| unread(&error))?;
            // Names that did not come in time are not names that changed.
            around.find(&page, &element).ok_or_else(|| {
                if Instant::now() >= until {
                    silent_app()
                } else {
                    stale_element()
                }
            })?
        }
    };
    if same_row(automation, listed)? {
        Ok(signs)
    } else {
        Err(stale_element())
    }
}

/// The elements around another one, with the names they had.
pub type Signs = Vec<(IUIAutomationElement, String)>;

/// The same question again, quicker: only what `in_place` found is asked for its name.
pub fn still_in_place(
    automation: &Automation,
    listed: &Listed,
    signs: &Signs,
) -> Result<(), HelperError> {
    for (element, was) in signs {
        let now = automation
            .name_now(element)
            .map_err(|error| unread(&error))?;
        if now != *was {
            return Err(stale_element());
        }
    }
    if same_row(automation, listed)? {
        Ok(())
    } else {
        Err(stale_element())
    }
}

/// `element` is `listed`, read just now.
pub fn same_size(listed: &Listed, element: &IUIAutomationElement) -> Result<(), HelperError> {
    let now = Spot::of(&uia::bounds(element), None);
    listed
        .spot
        .is_same(&now)
        .then_some(())
        .ok_or_else(stale_element)
}

/// Where `element`, read just now, is on its page.
pub fn spot(automation: &Automation, element: &IUIAutomationElement, signs: &Signs) -> Spot {
    let beside = signs
        .first()
        .and_then(|(sign, _)| automation.bounds_now(sign).ok());
    Spot::of(&uia::bounds(element), beside.as_ref())
}

fn same_row(automation: &Automation, listed: &Listed) -> Result<bool, HelperError> {
    let Some(row) = &listed.row else {
        return Ok(true);
    };
    let now = automation
        .names(row.live.get())
        .map_err(|error| unread(&error))?;
    Ok(place::is_same(&row.names, &now))
}

pub fn class_of(window: HWND) -> String {
    let mut buffer = [0u16; 256];
    let length = unsafe { GetClassNameW(window, &mut buffer) }.max(0) as usize;
    String::from_utf16_lossy(&buffer[..length])
}

/// Open menus, lists and dialogs that belong to `window` but are windows of their own.
pub fn popups_of(window: HWND, pid: u32) -> Vec<HWND> {
    struct Search {
        window: HWND,
        pid: u32,
        found: Vec<HWND>,
    }
    unsafe extern "system" fn collect(candidate: HWND, search: LPARAM) -> BOOL {
        let search = unsafe { &mut *(search.0 as *mut Search) };
        let shown = unsafe { IsWindowVisible(candidate) }.as_bool()
            && candidate != search.window
            && windows::pid_of(candidate) == search.pid;
        if shown && (is_owned_by(candidate, search.window) || is_menu(&class_of(candidate))) {
            search.found.push(candidate);
        }
        BOOL(1)
    }
    let mut search = Search {
        window,
        pid,
        found: Vec::new(),
    };
    unsafe {
        let _ = EnumWindows(Some(collect), LPARAM(&mut search as *mut Search as isize));
    }
    search.found
}

/// The windows that classic and newer Windows apps draw their menus in, which need no owner.
fn is_menu(class: &str) -> bool {
    [
        "#32768",
        "Microsoft.UI.Content.PopupWindowSiteBridge",
        "Xaml_WindowedPopupClass",
    ]
    .contains(&class)
}

fn is_owned_by(window: HWND, owner: HWND) -> bool {
    let mut above = window;
    for _ in 0..8 {
        match unsafe { GetWindow(above, GW_OWNER) } {
            Ok(next) if next == owner => return true,
            Ok(next) if !next.is_invalid() => above = next,
            _ => return false,
        }
    }
    false
}

fn read_tree(
    automation: &Automation,
    window: HWND,
    deadline: Instant,
) -> Result<(Vec<Found>, bool), HelperError> {
    // The elements travel back from the worker inside a wrapper that may cross threads.
    struct Tree(Vec<Found>, bool);
    unsafe impl Send for Tree {}
    let left = deadline.saturating_duration_since(Instant::now());
    let (worker, handle) = (automation.clone(), window.0 as isize);
    let whole = bounded::within(WHOLE_LIMIT.min(left), move || {
        let root = worker.window(HWND(handle as _)).ok()?;
        worker.whole(&root).ok().map(|found| Tree(found, true))
    });
    if let Some(Some(tree)) = whole {
        return Ok((tree.0, tree.1));
    }
    // Too much for one call, or part of it does not answer: take what comes in time.
    let left = deadline.saturating_duration_since(Instant::now());
    let worker = automation.clone();
    let tree = bounded::within(left + Duration::from_millis(500), move || {
        let root = worker.window(HWND(handle as _)).ok()?;
        let (found, complete) = worker.by_levels(&root, deadline, |_| true);
        Some(Tree(found, complete))
    });
    match tree {
        Some(Some(tree)) => Ok((tree.0, tree.1)),
        _ => Err(silent_app()),
    }
}

fn read_window(
    automation: &Automation,
    window: HWND,
    pid: u32,
    doing: &Doing,
) -> Result<Read, HelperError> {
    let deadline = Instant::now() + READ_LIMIT;
    let mut read = Read {
        nodes: Vec::new(),
        listed: Vec::new(),
        address: None,
        left_out_page: false,
        complete: true,
    };
    if unsafe { IsIconic(window) }.as_bool() {
        // Nothing of a minimised window is visible.
        return Ok(read);
    }
    doing.now("reading the window");
    let (found, complete) = read_tree(automation, window, deadline)?;
    read.complete = complete;
    let mut windows_seen = vec![window];
    windows_seen.extend(
        found
            .iter()
            .filter_map(|found| uia::native_window(&found.element)),
    );
    add(&mut read, found, window, pid);
    doing.now("reading its menus and dialogs");
    for popup in popups_of(window, pid) {
        if Instant::now() >= deadline {
            read.complete = false;
            break;
        }
        // Windows lists many of these below their owner already.
        if windows_seen.contains(&popup) {
            continue;
        }
        match read_tree(automation, popup, deadline) {
            Ok((found, complete)) => {
                windows_seen.extend(
                    found
                        .iter()
                        .filter_map(|found| uia::native_window(&found.element)),
                );
                read.complete &= complete;
                add(&mut read, found, popup, pid);
            }
            Err(_) => read.complete = false,
        }
    }
    doing.now("reading the address and the values");
    read_values(automation, read, pid, deadline)
}

/// Adds the elements that are really on screen in `window` and belong to the process.
fn add(read: &mut Read, found: Vec<Found>, window: HWND, pid: u32) {
    let frame = windows::frame_of(window).unwrap_or(Rect {
        x: 0,
        y: 0,
        width: 0,
        height: 0,
    });
    #[derive(Clone, Copy)]
    struct Place {
        /// The window the element is cut to.
        window: HWND,
        frame: Rect,
        /// The nearest element kept at or above it.
        kept: Option<usize>,
        in_page: bool,
    }
    let top = Place {
        window,
        frame,
        kept: None,
        in_page: false,
    };
    let mut places: Vec<Place> = Vec::with_capacity(found.len());
    let listing = Listing::new(
        found
            .iter()
            .map(|found| (found.parent, uia::near(&found.element))),
    );
    for (at, Found { parent, element }) in found.into_iter().enumerate() {
        let Place {
            mut window,
            mut frame,
            kept: above,
            in_page,
        } = parent.map_or(top, |parent| places[parent]);
        if let Some(own) = uia::native_window(&element)
            && own != window
            && unsafe { GetAncestor(own, GA_ROOT) } == own
            && let Some(own_frame) = windows::frame_of(own)
        {
            (window, frame) = (own, own_frame);
        }
        let is_page = uia::is_page(&element);
        let bounds = uia::bounds(&element);
        let shown = bounds.intersect(&frame);
        let kept = match shown {
            Some(shown) if uia::process(&element) == pid => {
                read.nodes.push(uia::describe(&element, above, shown));
                read.listed.push(Listed {
                    around: in_page.then(|| Around::of(&listing, &at)),
                    live: Live::new(element),
                    window: window.0 as isize,
                    spot: Spot::of(&bounds, None),
                    row: None,
                });
                Some(read.nodes.len() - 1)
            }
            _ => {
                read.left_out_page |= is_page && !in_page;
                above
            }
        };
        places.push(Place {
            window,
            frame,
            kept,
            in_page: in_page || is_page,
        });
    }
}

/// Fills in what kind of address each listed link on a page has, for as long as there is time. They
/// are asked one by one: finding them again in one call takes as long as the page is.
fn read_links(automation: &Automation, kept: &[Listed], elements: &mut [Element]) {
    let links: Vec<(usize, Listed)> = kept
        .iter()
        .enumerate()
        .filter(|(at, listed)| elements[*at].role == Role::Link && listed.is_in_page())
        .map(|(at, listed)| (at, listed.clone()))
        .collect();
    if links.is_empty() {
        return;
    }
    let (worker, links) = (automation.clone(), Apart::new(links));
    let deadline = Instant::now() + LINKS_LIMIT;
    let schemes = bounded::within(LINKS_LIMIT + LAST_LINK, move || {
        bounded::each_until(deadline, links.iter(), |(at, link)| {
            (*at, link.link_scheme(&worker, link.live.get()))
        })
    });
    for (at, scheme) in schemes.into_iter().flatten() {
        elements[at].link_scheme = scheme;
    }
}

/// Fills in the page's address, and the values, one call each, for as long as there is time.
fn read_values(
    automation: &Automation,
    read: Read,
    pid: u32,
    deadline: Instant,
) -> Result<Read, HelperError> {
    let worker = automation.clone();
    let left = deadline.saturating_duration_since(Instant::now());
    bounded::within(left + Duration::from_millis(1_000), move || {
        let mut read = read;
        let elements: Vec<(Option<usize>, &IUIAutomationElement)> = read
            .nodes
            .iter()
            .zip(&read.listed)
            .map(|(node, listed)| (node.parent, listed.live.get()))
            .collect();
        let mut seen = super::browser::look_among(&worker, &elements, pid);
        if read.left_out_page {
            seen.documents.push(None);
        }
        seen.complete = read.complete;
        read.address = match seen.page() {
            Page::At(address) => Some(address),
            Page::None | Page::Unclear => None,
        };
        for (node, listed) in read.nodes.iter_mut().zip(&read.listed) {
            if !uia::may_read_value(listed.live.get()) {
                continue;
            }
            if Instant::now() >= deadline {
                read.complete = false;
                break;
            }
            node.value = worker.value(listed.live.get());
        }
        read
    })
    .ok_or_else(silent_app)
}
