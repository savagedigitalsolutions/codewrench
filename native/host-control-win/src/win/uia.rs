//! Reading other apps through UI Automation: a whole window in one cached call, one element at a
//! time, and never longer than the caller has. An app that hangs costs a thread, not the helper.

use std::collections::VecDeque;
use std::time::{Duration, Instant};

use ::windows::Win32::Foundation::{HWND, LPARAM, POINT, RECT, WPARAM};
use ::windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance};
use ::windows::Win32::System::Variant::{VARIANT, VT_BOOL, VT_I4, VT_R8};
use ::windows::Win32::UI::Accessibility::*;
use ::windows::Win32::UI::WindowsAndMessaging::{
    ES_MULTILINE, GWL_STYLE, GetWindowLongW, SMTO_ABORTIFHUNG, SendMessageTimeoutW, WM_NULL,
};
use ::windows::core::{Interface, Result};

use crate::around::{Near, Side, Tree};
use crate::decide::{self, Node};
use crate::details;
use crate::hands::{Action, Role};
use crate::page_search::{Listed, PageSearch};
use crate::protocol::Rect;

/// A UI Automation object on its way to another thread. The helper's threads all live in the
/// multithreaded apartment, where these objects may be used from any of them.
#[derive(Clone)]
pub struct Shared<T>(T);

unsafe impl<T> Send for Shared<T> {}

impl<T> Shared<T> {
    pub fn new(object: T) -> Self {
        Shared(object)
    }

    pub fn get(&self) -> &T {
        &self.0
    }
}

pub type Live = Shared<IUIAutomationElement>;

pub const RESPONDS_LIMIT: Duration = Duration::from_millis(1_000);

/// Whether a search found something. Nothing when the app did not answer.
fn found(search: Result<IUIAutomationElement>) -> Option<bool> {
    match search {
        Ok(_) => Some(true),
        // Success with nothing in it.
        Err(error) => error.code().is_ok().then_some(false),
    }
}

/// Whether the thread of `window` answers at all.
pub fn responds(window: HWND) -> bool {
    let answered = unsafe {
        SendMessageTimeoutW(
            window,
            WM_NULL,
            WPARAM(0),
            LPARAM(0),
            SMTO_ABORTIFHUNG,
            RESPONDS_LIMIT.as_millis() as u32,
            None,
        )
    };
    answered.0 != 0
}

/// Everything about an element that does not need its value.
const PROPERTIES: [UIA_PROPERTY_ID; 30] = [
    UIA_ProcessIdPropertyId,
    UIA_NativeWindowHandlePropertyId,
    UIA_ControlTypePropertyId,
    UIA_FrameworkIdPropertyId,
    UIA_ClassNamePropertyId,
    UIA_AriaRolePropertyId,
    UIA_AriaPropertiesPropertyId,
    UIA_HeadingLevelPropertyId,
    UIA_NamePropertyId,
    UIA_BoundingRectanglePropertyId,
    UIA_IsOffscreenPropertyId,
    UIA_IsEnabledPropertyId,
    UIA_IsPasswordPropertyId,
    UIA_HasKeyboardFocusPropertyId,
    UIA_IsKeyboardFocusablePropertyId,
    UIA_IsInvokePatternAvailablePropertyId,
    UIA_IsTogglePatternAvailablePropertyId,
    UIA_ToggleToggleStatePropertyId,
    UIA_IsSelectionItemPatternAvailablePropertyId,
    UIA_SelectionItemIsSelectedPropertyId,
    UIA_IsExpandCollapsePatternAvailablePropertyId,
    UIA_ExpandCollapseExpandCollapseStatePropertyId,
    UIA_IsScrollItemPatternAvailablePropertyId,
    UIA_IsGridItemPatternAvailablePropertyId,
    UIA_IsRangeValuePatternAvailablePropertyId,
    UIA_IsTextPatternAvailablePropertyId,
    UIA_IsValuePatternAvailablePropertyId,
    UIA_ValueIsReadOnlyPropertyId,
    UIA_IsContentElementPropertyId,
    UIA_AccessKeyPropertyId,
];

/// An element of a window, and where its container is in the same list.
pub struct Found {
    pub parent: Option<usize>,
    pub element: IUIAutomationElement,
}

#[derive(Clone)]
pub struct Automation {
    api: IUIAutomation,
    /// An element with everything visible below it.
    tree: IUIAutomationCacheRequest,
    /// An element with its visible children only.
    level: IUIAutomationCacheRequest,
    one: IUIAutomationCacheRequest,
    value: IUIAutomationCacheRequest,
    /// An element with the names of everything in it, visible or not.
    names: IUIAutomationCacheRequest,
    /// Goes through what is visible, as `tree` and `level` do.
    walker: IUIAutomationTreeWalker,
}

unsafe impl Send for Automation {}

impl Automation {
    pub fn new() -> Result<Self> {
        unsafe {
            let api: IUIAutomation2 =
                CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)?;
            // A help only: every call to an app has its own time limit here as well.
            let _ = api.SetConnectionTimeout(1_000);
            let _ = api.SetTransactionTimeout(2_500);
            let api: IUIAutomation = api.cast()?;
            let visible = api.CreateAndCondition(
                &api.ControlViewCondition()?,
                &api.CreatePropertyCondition(UIA_IsOffscreenPropertyId, &VARIANT::from(false))?,
            )?;
            let request = |scope: TreeScope, filter: &IUIAutomationCondition| {
                let request = api.CreateCacheRequest()?;
                for property in PROPERTIES {
                    request.AddProperty(property)?;
                }
                request.SetTreeFilter(filter)?;
                request.SetTreeScope(scope)?;
                Ok::<_, ::windows::core::Error>(request)
            };
            let all = api.RawViewCondition()?;
            let value = api.CreateCacheRequest()?;
            value.AddProperty(UIA_ValueValuePropertyId)?;
            value.AddProperty(UIA_RangeValueValuePropertyId)?;
            value.SetTreeFilter(&all)?;
            let names = api.CreateCacheRequest()?;
            names.AddProperty(UIA_NamePropertyId)?;
            names.SetTreeFilter(&api.ControlViewCondition()?)?;
            names.SetTreeScope(TreeScope_Subtree)?;
            Ok(Automation {
                tree: request(TreeScope_Subtree, &visible)?,
                level: request(
                    TreeScope(TreeScope_Element.0 | TreeScope_Children.0),
                    &visible,
                )?,
                one: request(TreeScope_Element, &all)?,
                value,
                names,
                walker: api.CreateTreeWalker(&visible)?,
                api,
            })
        }
    }

    pub fn window(&self, window: HWND) -> Result<IUIAutomationElement> {
        unsafe { self.api.ElementFromHandleBuildCache(window, &self.one) }
    }

    pub fn focused(&self) -> Result<IUIAutomationElement> {
        unsafe { self.api.GetFocusedElementBuildCache(&self.one) }
    }

    /// Whether both stand for the same element. No when the app does not say.
    pub fn same(&self, one: &IUIAutomationElement, other: &IUIAutomationElement) -> bool {
        unsafe { self.api.CompareElements(one, other) }.is_ok_and(|same| same.as_bool())
    }

    /// The same, or nothing when the app does not say.
    pub fn is_same(
        &self,
        one: &IUIAutomationElement,
        other: &IUIAutomationElement,
    ) -> Option<bool> {
        let same = unsafe { self.api.CompareElements(one, other) };
        same.ok().map(|same| same.as_bool())
    }

    /// Whether `inner` is `outer` or a part of it a few levels down.
    pub fn is_within(&self, inner: &IUIAutomationElement, outer: &IUIAutomationElement) -> bool {
        std::iter::successors(Some(inner.clone()), |of| self.above(of))
            .take(4)
            .any(|element| self.same(&element, outer))
    }

    /// The field for text at a point of the screen, if there is one. Nothing at all when the app
    /// does not say.
    pub fn field_at(&self, point: POINT) -> Option<Option<IUIAutomationElement>> {
        let at = unsafe { self.api.ElementFromPointBuildCache(point, &self.one) }.ok()?;
        let field = std::iter::successors(Some(at), |of| self.above(of))
            .take_while(|element| !is_page(element))
            .take(8)
            .find(|element| {
                is_text_field(element) && is(element, UIA_IsTextPatternAvailablePropertyId)
            });
        Some(field)
    }

    fn above(&self, of: &IUIAutomationElement) -> Option<IUIAutomationElement> {
        unsafe { self.walker.GetParentElementBuildCache(of, &self.one).ok() }
    }

    /// The element as it is now. An error when it no longer exists.
    pub fn refresh(&self, element: &IUIAutomationElement) -> Result<IUIAutomationElement> {
        unsafe { element.BuildUpdatedCache(&self.one) }
    }

    /// The names in `root` as they are now, containers first. An error when it no longer exists.
    pub fn names(&self, root: &IUIAutomationElement) -> Result<Vec<String>> {
        let mut names = Vec::new();
        let mut waiting = vec![unsafe { root.BuildUpdatedCache(&self.names) }?];
        while let Some(element) = waiting.pop() {
            names.push(name(&element));
            waiting.extend(children(&element).into_iter().rev());
        }
        Ok(names)
    }

    /// The name of one element as it is now: the quickest question there is.
    pub fn name_now(&self, element: &IUIAutomationElement) -> Result<String> {
        unsafe { element.CurrentName() }.map(|name| String::from_utf16_lossy(&name))
    }

    pub fn bounds_now(&self, element: &IUIAutomationElement) -> Result<Rect> {
        unsafe { element.CurrentBoundingRectangle() }.map(rect)
    }

    /// What is visible around `element`, live, and where the element is in it. After `deadline`
    /// nothing more is found.
    pub fn page_until(
        &self,
        deadline: Instant,
        element: &IUIAutomationElement,
    ) -> Result<(LivePage<'_>, IUIAutomationElement)> {
        let page = LivePage {
            automation: self,
            deadline,
        };
        Ok((page, self.refresh(element)?))
    }

    /// Looks for a password field in every page in `window`. What is scrolled out of view counts as
    /// well.
    pub fn search_pages(&self, window: HWND) -> Option<PageSearch> {
        let is = |property, value: VARIANT| unsafe {
            self.api.CreatePropertyCondition(property, &value).ok()
        };
        let secret = is(UIA_IsPasswordPropertyId, VARIANT::from(true))?;
        let page = is(
            UIA_ControlTypePropertyId,
            VARIANT::from(UIA_DocumentControlTypeId.0),
        )?;
        unsafe {
            let any = self.api.ControlViewCondition().ok()?;
            let root = self.api.ElementFromHandle(window).ok()?;
            let pages = root.FindAll(TreeScope_Subtree, &page).ok()?;
            let mut listed = Vec::new();
            for at in 0..pages.Length().ok()? {
                let page = pages.GetElement(at).ok()?;
                let has_content = found(page.FindFirst(TreeScope_Children, &any));
                listed.push(Listed {
                    has_content,
                    is_frame: has_content == Some(false) && self.page_of(&page).is_some(),
                });
            }
            // Last, so that it is about what is there now.
            let password = found(root.FindFirst(TreeScope_Subtree, &secret));
            Some(PageSearch { listed, password })
        }
    }

    /// The document of the web page `element` is in.
    pub fn page_of(&self, element: &IUIAutomationElement) -> Option<IUIAutomationElement> {
        std::iter::successors(self.above(element), |of| self.above(of)).find(is_page)
    }

    /// Everything visible in `root`, containers first, in one call to the app.
    pub fn whole(&self, root: &IUIAutomationElement) -> Result<Vec<Found>> {
        let mut found = Vec::new();
        let mut waiting = vec![(None, unsafe { root.BuildUpdatedCache(&self.tree) }?)];
        while let Some((parent, element)) = waiting.pop() {
            let at = found.len();
            waiting.extend(
                children(&element)
                    .into_iter()
                    .rev()
                    .map(|child| (Some(at), child)),
            );
            found.push(Found { parent, element });
        }
        Ok(found)
    }

    /// What is visible in `root`, level by level until `deadline`, and whether that was all.
    /// Nothing below an element that `enter` refuses is looked at.
    pub fn by_levels(
        &self,
        root: &IUIAutomationElement,
        deadline: Instant,
        enter: impl Fn(&IUIAutomationElement) -> bool,
    ) -> (Vec<Found>, bool) {
        let mut elements = vec![root.clone()];
        let mut below: Vec<Vec<usize>> = vec![Vec::new()];
        let mut waiting = VecDeque::from([0]);
        let mut complete = true;
        while let Some(at) = waiting.pop_front() {
            if Instant::now() >= deadline {
                complete = false;
                break;
            }
            if at != 0 && !enter(&elements[at]) {
                continue;
            }
            let Ok(full) = (unsafe { elements[at].BuildUpdatedCache(&self.level) }) else {
                // Gone since its container was read, or its app did not answer.
                complete = false;
                continue;
            };
            for child in children(&full) {
                let index = elements.len();
                elements.push(child);
                below.push(Vec::new());
                below[at].push(index);
                waiting.push_back(index);
            }
        }
        let mut found = Vec::with_capacity(elements.len());
        let mut waiting = vec![(None, 0)];
        while let Some((parent, index)) = waiting.pop() {
            let at = found.len();
            waiting.extend(below[index].iter().rev().map(|&child| (Some(at), child)));
            found.push(Found {
                parent,
                element: elements[index].clone(),
            });
        }
        (found, complete)
    }

    /// The selected text of a field. Only for one whose value may be read.
    pub fn selected(&self, element: &IUIAutomationElement) -> Option<String> {
        if !may_read_value(element) {
            return None;
        }
        unsafe {
            let pattern: IUIAutomationTextPattern =
                element.GetCurrentPatternAs(UIA_TextPatternId).ok()?;
            let ranges = pattern.GetSelection().ok()?;
            let text = ranges.GetElement(0).ok()?.GetText(1_000_000).ok()?;
            Some(String::from_utf16_lossy(&text))
        }
    }

    /// The text of a field behind the caret. Nothing while something is selected. Only for one
    /// whose value may be read.
    pub fn behind_caret(&self, element: &IUIAutomationElement) -> Option<String> {
        if !may_read_value(element) {
            return None;
        }
        let (start, end) = (TextPatternRangeEndpoint_Start, TextPatternRangeEndpoint_End);
        unsafe {
            let pattern: IUIAutomationTextPattern =
                element.GetCurrentPatternAs(UIA_TextPatternId).ok()?;
            let caret = pattern.GetSelection().ok()?.GetElement(0).ok()?;
            if caret.CompareEndpoints(start, &caret, end).ok()? != 0 {
                return None;
            }
            let behind = pattern.DocumentRange().ok()?;
            behind.MoveEndpointByRange(start, &caret, end).ok()?;
            let text = behind.GetText(1_000_000).ok()?;
            Some(String::from_utf16_lossy(&text))
        }
    }

    /// The value of an element whose cached properties say it is not a password field.
    pub fn value(&self, element: &IUIAutomationElement) -> Option<String> {
        if !may_read_value(element) {
            return None;
        }
        unsafe {
            if is(element, UIA_IsValuePatternAvailablePropertyId) {
                let fresh = element.BuildUpdatedCache(&self.value).ok()?;
                return cached_value(&fresh);
            }
            if is(element, UIA_IsTextPatternAvailablePropertyId) {
                let pattern: IUIAutomationTextPattern =
                    element.GetCurrentPatternAs(UIA_TextPatternId).ok()?;
                let text = pattern.DocumentRange().ok()?.GetText(1_000_000).ok()?;
                return Some(String::from_utf16_lossy(&text));
            }
            if is(element, UIA_IsRangeValuePatternAvailablePropertyId) {
                let fresh = element.BuildUpdatedCache(&self.value).ok()?;
                let value = fresh
                    .GetCachedPropertyValueEx(UIA_RangeValueValuePropertyId, true)
                    .ok()?;
                return (value.vt() == VT_R8)
                    .then(|| f64::try_from(&value).ok())
                    .flatten()
                    .map(|value| value.to_string());
            }
        }
        None
    }

    /// The address of a page, which is its document's value.
    pub fn document_address(&self, element: &IUIAutomationElement) -> Option<String> {
        if !is_page(element) || is(element, UIA_IsPasswordPropertyId) {
            return None;
        }
        cached_value(&unsafe { element.BuildUpdatedCache(&self.value) }.ok()?)
    }

    /// The scheme of a link's address. Only `Listed::link_scheme` knows whether it is on a page.
    pub fn link_scheme(&self, element: &IUIAutomationElement) -> Option<String> {
        if control(element) != UIA_HyperlinkControlTypeId {
            return None;
        }
        let fresh = unsafe { element.BuildUpdatedCache(&self.value) }.ok()?;
        details::scheme_of(&cached_value(&fresh)?)
    }
}

/// The elements of a page as they are now. Each step is one call to the app.
pub struct LivePage<'a> {
    automation: &'a Automation,
    deadline: Instant,
}

impl LivePage<'_> {
    fn step(
        &self,
        step: impl FnOnce(
            &IUIAutomationTreeWalker,
            &IUIAutomationCacheRequest,
        ) -> Result<IUIAutomationElement>,
    ) -> Option<IUIAutomationElement> {
        if Instant::now() >= self.deadline {
            return None;
        }
        step(&self.automation.walker, &self.automation.one).ok()
    }
}

impl Tree for LivePage<'_> {
    type At = IUIAutomationElement;

    fn near(&self, at: &Self::At) -> Near {
        near(at)
    }

    fn container(&self, at: &Self::At) -> Option<Self::At> {
        self.step(|walker, one| unsafe { walker.GetParentElementBuildCache(at, one) })
    }

    fn beside(&self, at: &Self::At, side: Side) -> Option<Self::At> {
        self.step(|walker, one| unsafe {
            match side {
                Side::Before => walker.GetPreviousSiblingElementBuildCache(at, one),
                Side::After => walker.GetNextSiblingElementBuildCache(at, one),
            }
        })
    }

    fn inside(&self, at: &Self::At, going: Side) -> Option<Self::At> {
        self.step(|walker, one| unsafe {
            match going {
                Side::Before => walker.GetLastChildElementBuildCache(at, one),
                Side::After => walker.GetFirstChildElementBuildCache(at, one),
            }
        })
    }
}

/// What a look around another element needs to know of this one.
pub fn near(element: &IUIAutomationElement) -> Near {
    Near {
        kind: control(element).0,
        name: name(element),
        is_border: is_page(element) || native_window(element).is_some(),
        is_field: is_text_field(element),
    }
}

/// The value read into the cache, when the app gave one.
fn cached_value(element: &IUIAutomationElement) -> Option<String> {
    let value = unsafe { element.GetCachedPropertyValueEx(UIA_ValueValuePropertyId, true) }.ok()?;
    ::windows::core::BSTR::try_from(&value)
        .ok()
        .map(|value| String::from_utf16_lossy(&value))
}

fn children(element: &IUIAutomationElement) -> Vec<IUIAutomationElement> {
    // No children is reported as an error.
    unsafe {
        let Ok(children) = element.GetCachedChildren() else {
            return Vec::new();
        };
        (0..children.Length().unwrap_or(0))
            .filter_map(|index| children.GetElement(index).ok())
            .collect()
    }
}

/// A cached yes or no that the app really gave. Automation reads a missing one as no.
pub fn flag(element: &IUIAutomationElement, property: UIA_PROPERTY_ID) -> Option<bool> {
    let value = unsafe { element.GetCachedPropertyValueEx(property, true) }.ok()?;
    (value.vt() == VT_BOOL)
        .then(|| bool::try_from(&value).ok())
        .flatten()
}

pub fn is(element: &IUIAutomationElement, property: UIA_PROPERTY_ID) -> bool {
    flag(element, property) == Some(true)
}

fn number(element: &IUIAutomationElement, property: UIA_PROPERTY_ID) -> Option<i32> {
    let value = unsafe { element.GetCachedPropertyValueEx(property, true) }.ok()?;
    (value.vt() == VT_I4)
        .then(|| i32::try_from(&value).ok())
        .flatten()
}

pub fn control(element: &IUIAutomationElement) -> UIA_CONTROLTYPE_ID {
    unsafe { element.CachedControlType() }.unwrap_or(UIA_CustomControlTypeId)
}

pub fn process(element: &IUIAutomationElement) -> u32 {
    unsafe { element.CachedProcessId() }.unwrap_or(0) as u32
}

pub fn native_window(element: &IUIAutomationElement) -> Option<HWND> {
    unsafe { element.CachedNativeWindowHandle() }
        .ok()
        .filter(|window| !window.is_invalid())
}

fn string(value: Result<::windows::core::BSTR>) -> String {
    value.map_or(String::new(), |value| String::from_utf16_lossy(&value))
}

pub fn name(element: &IUIAutomationElement) -> String {
    string(unsafe { element.CachedName() })
}

pub fn class(element: &IUIAutomationElement) -> String {
    string(unsafe { element.CachedClassName() })
}

pub fn has_focus(element: &IUIAutomationElement) -> bool {
    unsafe { element.CachedHasKeyboardFocus() }.is_ok_and(|focus| focus.as_bool())
}

pub fn bounds(element: &IUIAutomationElement) -> Rect {
    rect(unsafe { element.CachedBoundingRectangle() }.unwrap_or_default())
}

fn rect(rect: RECT) -> Rect {
    Rect {
        x: rect.left,
        y: rect.top,
        width: rect.right.saturating_sub(rect.left),
        height: rect.bottom.saturating_sub(rect.top),
    }
}

/// Drawn by a browser engine rather than by the app's own toolkit.
pub fn is_web(element: &IUIAutomationElement) -> bool {
    let framework = string(unsafe { element.CachedFrameworkId() });
    matches!(framework.as_str(), "Chrome" | "Gecko")
}

/// The document of a web page, whose value is the page's address.
pub fn is_page(element: &IUIAutomationElement) -> bool {
    control(element) == UIA_DocumentControlTypeId && is_web(element)
}

fn is_multiline(element: &IUIAutomationElement) -> bool {
    if string(unsafe { element.CachedAriaProperties() }).contains("multiline=true") {
        return true;
    }
    native_window(element).is_some_and(|window| {
        class(element).to_lowercase().contains("edit")
            && unsafe { GetWindowLongW(window, GWL_STYLE) } & ES_MULTILINE != 0
    })
}

#[allow(non_upper_case_globals)]
fn role(element: &IUIAutomationElement) -> Role {
    let aria = string(unsafe { element.CachedAriaRole() }).to_lowercase();
    match aria.split_whitespace().next().unwrap_or("") {
        "heading" => return Role::Heading,
        "row" => return Role::Row,
        "cell" | "gridcell" | "columnheader" | "rowheader" => return Role::Cell,
        _ => {}
    }
    let control = control(element);
    if control == UIA_TextControlTypeId
        && number(element, UIA_HeadingLevelPropertyId)
            .is_some_and(|level| level > HeadingLevel_None.0)
    {
        return Role::Heading;
    }
    match control {
        UIA_ButtonControlTypeId | UIA_SplitButtonControlTypeId => Role::Button,
        UIA_HyperlinkControlTypeId => Role::Link,
        UIA_EditControlTypeId if is_multiline(element) => Role::TextArea,
        UIA_EditControlTypeId | UIA_SpinnerControlTypeId => Role::TextField,
        UIA_DocumentControlTypeId if is_web(element) => Role::WebArea,
        UIA_DocumentControlTypeId => Role::TextArea,
        UIA_CheckBoxControlTypeId => Role::Checkbox,
        UIA_RadioButtonControlTypeId => Role::Radio,
        UIA_MenuControlTypeId | UIA_MenuBarControlTypeId => Role::Menu,
        UIA_MenuItemControlTypeId => Role::MenuItem,
        UIA_TabItemControlTypeId => Role::Tab,
        UIA_ListControlTypeId | UIA_TreeControlTypeId => Role::List,
        UIA_ListItemControlTypeId | UIA_TreeItemControlTypeId => Role::ListItem,
        UIA_DataItemControlTypeId if is(element, UIA_IsGridItemPatternAvailablePropertyId) => {
            Role::Cell
        }
        UIA_DataItemControlTypeId => Role::Row,
        UIA_HeaderItemControlTypeId => Role::Cell,
        UIA_ComboBoxControlTypeId => Role::ComboBox,
        UIA_SliderControlTypeId => Role::Slider,
        UIA_ImageControlTypeId => Role::Image,
        UIA_TextControlTypeId => Role::Text,
        UIA_ToolBarControlTypeId | UIA_AppBarControlTypeId => Role::Toolbar,
        UIA_WindowControlTypeId => Role::Window,
        UIA_GroupControlTypeId
        | UIA_PaneControlTypeId
        | UIA_TabControlTypeId
        | UIA_DataGridControlTypeId
        | UIA_TableControlTypeId
        | UIA_HeaderControlTypeId
        | UIA_StatusBarControlTypeId
        | UIA_TitleBarControlTypeId => Role::Group,
        _ => Role::Other,
    }
}

pub fn takes_press(element: &IUIAutomationElement) -> bool {
    decide::takes_press(role(element))
}

pub fn is_text_field(element: &IUIAutomationElement) -> bool {
    decide::is_text(role(element))
}

/// Whether the element is a field for text or may be one, as a document that can be written in is.
pub fn may_take_text(element: &IUIAutomationElement) -> bool {
    is_text_field(element)
        || (control(element) == UIA_DocumentControlTypeId
            && flag(element, UIA_ValueIsReadOnlyPropertyId) != Some(true))
}

/// A field that does not say whether it holds a password is treated as if it might.
pub fn may_read_value(element: &IUIAutomationElement) -> bool {
    let role = role(element);
    match flag(element, UIA_IsPasswordPropertyId) {
        Some(true) => false,
        Some(false) => decide::is_text(role) || matches!(role, Role::Slider | Role::Cell),
        None => matches!(role, Role::Slider | Role::Cell),
    }
}

/// Whether the text of the element can be set as a whole.
fn takes_text(element: &IUIAutomationElement, role: Role) -> bool {
    decide::is_text(role)
        && flag(element, UIA_IsPasswordPropertyId) == Some(false)
        && is(element, UIA_IsValuePatternAvailablePropertyId)
        && flag(element, UIA_ValueIsReadOnlyPropertyId) == Some(false)
}

fn actions(element: &IUIAutomationElement, role: Role) -> Vec<Action> {
    if unsafe { element.CachedIsEnabled() }.is_ok_and(|enabled| !enabled.as_bool()) {
        return Vec::new();
    }
    let selects = is(element, UIA_IsSelectionItemPatternAvailablePropertyId);
    let expands = is(element, UIA_IsExpandCollapsePatternAvailablePropertyId)
        && number(element, UIA_ExpandCollapseExpandCollapseStatePropertyId)
            .is_some_and(|state| state != ExpandCollapseState_LeafNode.0);
    let focuses = decide::offers_focus(
        is(element, UIA_IsKeyboardFocusablePropertyId),
        decide::is_text(role),
        flag(element, UIA_IsPasswordPropertyId),
    );
    let presses = is(element, UIA_IsInvokePatternAvailablePropertyId)
        || is(element, UIA_IsTogglePatternAvailablePropertyId)
        || (selects && matches!(role, Role::Radio | Role::Tab | Role::ListItem))
        || expands;
    let has_menu = focuses
        && matches!(
            role,
            Role::Link
                | Role::TextField
                | Role::TextArea
                | Role::ListItem
                | Role::Row
                | Role::Cell
                | Role::Tab
                | Role::Image
        );
    [
        (presses, Action::Press),
        (focuses, Action::Focus),
        (takes_text(element, role), Action::SetText),
        (has_menu, Action::ShowMenu),
        (expands, Action::Expand),
        (selects, Action::Select),
        (
            is(element, UIA_IsScrollItemPatternAvailablePropertyId),
            Action::ScrollIntoView,
        ),
    ]
    .into_iter()
    .filter_map(|(offered, action)| offered.then_some(action))
    .collect()
}

/// An element as its cached properties describe it. Its value is read separately.
pub fn describe(element: &IUIAutomationElement, parent: Option<usize>, place: Rect) -> Node {
    let role = role(element);
    let has_state = |property| is(element, property);
    Node {
        parent,
        role,
        name: name(element),
        bounds: place.into(),
        enabled: unsafe { element.CachedIsEnabled() }.is_ok_and(|enabled| enabled.as_bool()),
        focused: has_focus(element),
        // Neither on nor off is left out.
        checked: has_state(UIA_IsTogglePatternAvailablePropertyId)
            .then(|| number(element, UIA_ToggleToggleStatePropertyId))
            .flatten()
            .filter(|state| *state != ToggleState_Indeterminate.0)
            .map(|state| state == ToggleState_On.0),
        selected: has_state(UIA_IsSelectionItemPatternAvailablePropertyId)
            .then(|| is(element, UIA_SelectionItemIsSelectedPropertyId)),
        expanded: has_state(UIA_IsExpandCollapsePatternAvailablePropertyId)
            .then(|| number(element, UIA_ExpandCollapseExpandCollapseStatePropertyId))
            .flatten()
            .filter(|state| *state != ExpandCollapseState_LeafNode.0)
            .map(|state| state != ExpandCollapseState_Collapsed.0),
        secure: has_state(UIA_IsPasswordPropertyId),
        value: None,
        access_key: details::access_key(&string(unsafe { element.CachedAccessKey() })),
        link_scheme: None,
        actions: actions(element, role),
    }
}
