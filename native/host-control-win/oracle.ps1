# The desktop test's own view of Windows, independent of the helper: one JSON request per line in,
# one JSON answer per line out. Used by desktop-test.mjs only.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class CwDesktop {
  public struct Rect { public int Left, Top, Right, Bottom; }
  public struct Point { public int X, Y; }
  delegate bool Each(IntPtr window, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each each, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, Each each, IntPtr data);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder text, int size);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out Rect rect);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint kind);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr window, int how);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr window, uint message, IntPtr a, IntPtr b);
  [DllImport("user32.dll")] static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern void mouse_event(uint flags, int x, int y, uint data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr window, int name, out int value, int size);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
  public static uint Pid(IntPtr window) { uint pid; GetWindowThreadProcessId(window, out pid); return pid; }
  public static string Title(IntPtr window) { var text = new StringBuilder(1024); GetWindowText(window, text, 1024); return text.ToString(); }
  public static string Class(IntPtr window) { var text = new StringBuilder(256); GetClassName(window, text, 256); return text.ToString(); }
  public static Rect Bounds(IntPtr window) { Rect rect; GetWindowRect(window, out rect); return rect; }
  public static IntPtr RootAt(int x, int y) { return GetAncestor(WindowFromPoint(new Point { X = x, Y = y }), 2); }
  public static List<IntPtr> Windows() {
    var found = new List<IntPtr>();
    EnumWindows((window, data) => { if (IsWindowVisible(window)) found.Add(window); return true; }, IntPtr.Zero);
    return found;
  }
  public static IntPtr Child(IntPtr parent, string name) {
    var best = IntPtr.Zero; long size = 0;
    EnumChildWindows(parent, (window, data) => {
      if (IsWindowVisible(window) && Class(window) == name) {
        var rect = Bounds(window); long area = (long)(rect.Right - rect.Left) * (rect.Bottom - rect.Top);
        if (area > size) { size = area; best = window; }
      }
      return true;
    }, IntPtr.Zero);
    return best;
  }
  public static void Place(IntPtr window, int x, int y, int width, int height) {
    ShowWindow(window, 9);
    SetWindowPos(window, IntPtr.Zero, x, y, width, height, 0x14);
  }
  // Changes only the order of the windows: nothing is activated, moved or resized.
  public static void Behind(IntPtr window, IntPtr other) { SetWindowPos(window, other, 0, 0, 0, 0, 0x13); }
  static void Click(int x, int y) {
    SetCursorPos(x, y);
    mouse_event(2, 0, 0, 0, UIntPtr.Zero); mouse_event(4, 0, 0, 0, UIntPtr.Zero);
  }
  // Windows may refuse the request, for example while Search has the focus. A click on the empty
  // part of the title bar, left of its buttons, is never refused and keeps the caret where it was.
  public static void Front(IntPtr window) {
    SetForegroundWindow(window);
    for (int wait = 0; wait < 10; wait++) {
      if (GetForegroundWindow() == window) return;
      System.Threading.Thread.Sleep(50);
    }
    var rect = Bounds(window);
    int x = rect.Right - 220, y = rect.Top + 14;
    if (RootAt(x, y) == window) Click(x, y);
  }
  // Clicks an empty part of the desktop, as a person does to leave Start or Search.
  public static bool ClickDesktop() {
    int x = GetSystemMetrics(0) - 200, y = GetSystemMetrics(1) - 150;
    string name = Class(RootAt(x, y));
    if (name != "Progman" && name != "WorkerW") return false;
    Click(x, y);
    return true;
  }
  // A closed Start menu can stay the front window, but cloaked: not on the screen.
  public static bool Cloaked(IntPtr window) { int value; return DwmGetWindowAttribute(window, 14, out value, 4) == 0 && value != 0; }
  public static void Escape() { keybd_event(0x1B, 0, 0, UIntPtr.Zero); keybd_event(0x1B, 0, 2, UIntPtr.Zero); }
  // What Alt with a letter does, or Alt alone. The window has to be in front.
  public static void OpenMenu(IntPtr window, int letter) { PostMessage(window, 0x112, (IntPtr)0xF100, (IntPtr)letter); }
  public static void LeaveMenu(IntPtr window) { PostMessage(window, 0x1F, IntPtr.Zero, IntPtr.Zero); }
  public static void Close(IntPtr window) { PostMessage(window, 0x10, IntPtr.Zero, IntPtr.Zero); }
}
'@
[CwDesktop]::SetProcessDPIAware() | Out-Null

function Get-Rect($handle) {
  $rect = [CwDesktop]::Bounds($handle)
  @{ x = $rect.Left; y = $rect.Top; width = $rect.Right - $rect.Left; height = $rect.Bottom - $rect.Top }
}
function Get-Exe($id) {
  $process = Get-Process -Id $id -ErrorAction SilentlyContinue
  if ($process) { "$($process.ProcessName).exe".ToLowerInvariant() } else { '' }
}
function Invoke-Request($request) {
  $handle = [IntPtr][long]($request.handle)
  switch ($request.op) {
    'machine' {
      $os = Get-CimInstance Win32_OperatingSystem
      @{ os = "$($os.Caption) $($os.Version)"; session = (Get-Process -Id $PID).SessionId
        width = [CwDesktop]::GetSystemMetrics(0); height = [CwDesktop]::GetSystemMetrics(1) }
    }
    'find' {
      foreach ($window in [CwDesktop]::Windows()) {
        if ([CwDesktop]::Title($window).Contains($request.title)) {
          $id = [CwDesktop]::Pid($window)
          if ((Get-Exe $id) -eq $request.exe) { return @{ handle = $window.ToInt64(); pid = $id } }
        }
      }
      @{ handle = 0 }
    }
    'foreground' {
      $window = [CwDesktop]::GetForegroundWindow()
      @{ handle = $window.ToInt64(); pid = [CwDesktop]::Pid($window); title = [CwDesktop]::Title($window)
        class = [CwDesktop]::Class($window) }
    }
    'windowAt' { @{ handle = [CwDesktop]::RootAt($request.x, $request.y).ToInt64() } }
    'count' { @([CwDesktop]::Windows() | Where-Object { [CwDesktop]::Pid($_) -eq $request.pid -and [CwDesktop]::Title($_) }).Count }
    'place' { [CwDesktop]::Place($handle, $request.x, $request.y, $request.width, $request.height); @{} }
    'front' { [CwDesktop]::Front($handle); @{} }
    'behind' { [CwDesktop]::Behind($handle, [IntPtr][long]($request.other)); @{} }
    # Windows opens Start by itself after a sign-in. Closed, it can still keep the focus.
    'closeStart' {
      for ($try = 0; $try -lt 10; $try++) {
        $front = [CwDesktop]::GetForegroundWindow()
        $exe = Get-Exe ([CwDesktop]::Pid($front))
        if ($exe -notin 'startmenuexperiencehost.exe', 'searchhost.exe') { return @{} }
        if (-not [CwDesktop]::Cloaked($front) -or -not [CwDesktop]::ClickDesktop()) { [CwDesktop]::Escape() }
        Start-Sleep -Milliseconds 500
      }
      throw "$exe kept the focus"
    }
    # The test's own folders, those of a cancelled run included.
    'closeFolders' {
      foreach ($window in [CwDesktop]::Windows()) {
        if ([CwDesktop]::Title($window) -cmatch '^files-[0-9a-f]{8}\b' -and (Get-Exe ([CwDesktop]::Pid($window))) -eq 'explorer.exe') { [CwDesktop]::Close($window) }
      }
      @{}
    }
    'rect' { Get-Rect $handle }
    'child' {
      $child = [CwDesktop]::Child($handle, $request.class)
      if ($child -eq [IntPtr]::Zero) { @{ handle = 0 } } else { Get-Rect $child }
    }
    'focused' {
      # What kind of control has the caret, never its name or value.
      $element = [System.Windows.Automation.AutomationElement]::FocusedElement
      $value = $null
      $hasValue = $element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$value)
      $text = $null
      $hasText = $element.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$text)
      @{ type = $element.Current.ControlType.ProgrammaticName; class = $element.Current.ClassName
        framework = $element.Current.FrameworkId; exe = Get-Exe $element.Current.ProcessId
        value = $hasValue; readOnly = $(if ($hasValue) { $value.Current.IsReadOnly } else { $null }); text = $hasText }
    }
    'build' {
      Add-Type -Path $request.source -OutputAssembly $request.built -OutputType WindowsApplication `
        -ReferencedAssemblies System.Windows.Forms, System.Drawing
      @{}
    }
    'openMenu' { [CwDesktop]::OpenMenu($handle, $(if ($request.key) { [int][char]$request.key } else { 0 })); @{} }
    'leaveMenu' { [CwDesktop]::LeaveMenu($handle); @{} }
    'holders' {
      # Everything around a link of the test's own page, nearest first, up to its window.
      $root = [System.Windows.Automation.AutomationElement]::FromHandle($handle)
      $isLink = New-Object System.Windows.Automation.AndCondition(
        (New-Object System.Windows.Automation.PropertyCondition(
          [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
          [System.Windows.Automation.ControlType]::Hyperlink)),
        (New-Object System.Windows.Automation.PropertyCondition(
          [System.Windows.Automation.AutomationElement]::NameProperty, $request.link)))
      $element = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $isLink)
      if (-not $element) { throw 'the link was not found' }
      $holders = @()
      while ($element -ne $root) {
        $element = [System.Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($element)
        if (-not $element) { throw 'the link does not lead up to the window' }
        $rect = $element.Current.BoundingRectangle
        $holders += @{ type = $element.Current.ControlType.ProgrammaticName -replace '^ControlType\.', ''
          named = [bool]$element.Current.Name.Trim(); x = [int]$rect.X; y = [int]$rect.Y
          width = [int]$rect.Width; height = [int]$rect.Height }
      }
      , $holders
    }
    'pages' {
      # How much of its pages a browser window describes, in numbers. This is a UI Automation client
      # as well, so what it finds may have been described because it asked.
      $root = [System.Windows.Automation.AutomationElement]::FromHandle($handle)
      $isPage = New-Object System.Windows.Automation.PropertyCondition(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
        [System.Windows.Automation.ControlType]::Document)
      $pages = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $isPage)
      $inside = 0
      $hidden = 0
      foreach ($page in $pages) {
        if ($page.Current.IsOffscreen) { $hidden++ }
        $inside += $page.FindAll([System.Windows.Automation.TreeScope]::Descendants,
          [System.Windows.Automation.Condition]::TrueCondition).Count
      }
      @{ pages = $pages.Count; hidden = $hidden; inside = $inside }
    }
    default { throw "unknown request $($request.op)" }
  }
}

[Console]::Out.WriteLine('{"ready":true}')
while ($null -ne ($line = [Console]::In.ReadLine())) {
  try { $answer = @{ result = (Invoke-Request ($line | ConvertFrom-Json)) } }
  catch { $answer = @{ error = $_.Exception.Message } }
  [Console]::Out.WriteLine(($answer | ConvertTo-Json -Compress -Depth 5))
}
