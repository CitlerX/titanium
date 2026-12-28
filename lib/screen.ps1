# Reads and steers the windows on this computer. Run by screen.js, which passes the values in $v.
Add-Type -ReferencedAssemblies UIAutomationClient, UIAutomationTypes, WindowsBase, System.Drawing, System.Windows.Forms, System.Web.Extensions -TypeDefinition @'
using System; using System.Collections.Generic; using System.Diagnostics; using System.Drawing; using System.IO; using System.Runtime.InteropServices; using System.Text; using System.Threading;
using System.Windows.Automation;
public static class Desk {
  delegate bool Each(IntPtr h, IntPtr p);
  [StructLayout(LayoutKind.Sequential)] public struct R { public int L, T, Rt, B; }
  [StructLayout(LayoutKind.Sequential)] public struct P { public int X, Y; }
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr c);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each e, IntPtr p);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool on);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(P p);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint f);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern void mouse_event(uint f, int x, int y, int d, int e);
  [DllImport("user32.dll")] static extern void keybd_event(byte k, byte s, uint f, int e);
  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint k, uint kind);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out int v, int n);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out R v, int n);

  public static void Start() { SetProcessDPIAware(); try { SetThreadDpiAwarenessContext((IntPtr)(-4)); } catch { } }
  static uint Pid(IntPtr h) { uint p; GetWindowThreadProcessId(h, out p); return p; }
  static string App(IntPtr h) { try { return Process.GetProcessById((int)Pid(h)).ProcessName; } catch { return ""; } }
  static string Title(IntPtr h) { var s = new StringBuilder(300); GetWindowText(h, s, 300); return s.ToString(); }
  static bool Shown(IntPtr h) { int cloaked; DwmGetWindowAttribute(h, 14, out cloaked, 4); return IsWindowVisible(h) && cloaked == 0; }
  static List<IntPtr> All() { var l = new List<IntPtr>(); EnumWindows((h, p) => { if (Shown(h)) l.Add(h); return true; }, IntPtr.Zero); return l; }
  public static List<IntPtr> Windows() { return All().FindAll(h => Title(h) != "" && (GetWindowLong(h, -20) & 0x80) == 0 && Title(h) != "Program Manager"); }

  public static bool Focus(IntPtr h) {
    if (!IsWindow(h)) return false;
    if (IsIconic(h)) { ShowWindow(h, 9); Thread.Sleep(300); }
    for (int i = 0; i < 3 && GetForegroundWindow() != h; i++) {
      uint other = Pid(GetForegroundWindow()), x; uint thread = GetWindowThreadProcessId(GetForegroundWindow(), out x), me = GetCurrentThreadId();
      if (i == 2) { keybd_event(0x12, 0, 0, 0); keybd_event(0x12, 0, 2, 0); } // Windows only lets the newest user of the keyboard change windows
      AttachThreadInput(me, thread, true); BringWindowToTop(h); SetForegroundWindow(h); AttachThreadInput(me, thread, false);
      Thread.Sleep(200);
    }
    return GetForegroundWindow() == h;
  }

  // The window in front, and menus and lists it has opened on top of itself.
  static List<IntPtr> Front(IntPtr h) {
    var l = new List<IntPtr>();
    foreach (var w in All()) { if (w == h) break; if (Pid(w) == Pid(h) && (Title(w) == "" || GetAncestor(w, 3) == h)) l.Add(w); }
    l.Add(h); return l;
  }
  static R Box(IntPtr h) { R r; DwmGetWindowAttribute(h, 9, out r, 16); return r; }

  static readonly ControlType[] Kinds = { ControlType.Button, ControlType.SplitButton, ControlType.Hyperlink, ControlType.Edit, ControlType.ComboBox, ControlType.CheckBox, ControlType.RadioButton, ControlType.TabItem, ControlType.MenuItem, ControlType.ListItem, ControlType.TreeItem, ControlType.DataItem, ControlType.Slider, ControlType.Document, ControlType.Text };

  static string problem;
  static AutomationElement[] hidden; // same order as the list
  static List<object> Items(IntPtr top, R box) {
    var elements = new List<AutomationElement>();
    var list = new List<object>();
    var kinds = new List<Condition>(); foreach (var k in Kinds) kinds.Add(new PropertyCondition(AutomationElement.ControlTypeProperty, k));
    var want = new OrCondition(kinds.ToArray());
    var cache = new CacheRequest();
    foreach (var p in new[] { AutomationElement.NameProperty, AutomationElement.IsOffscreenProperty, AutomationElement.ControlTypeProperty, AutomationElement.BoundingRectangleProperty, AutomationElement.IsPasswordProperty, AutomationElement.IsEnabledProperty, ValuePattern.ValueProperty, TogglePattern.ToggleStateProperty }) cache.Add(p);
    foreach (var h in Front(top)) {
      AutomationElementCollection found;
      try { using (cache.Activate()) found = AutomationElement.FromHandle(h).FindAll(TreeScope.Descendants, want); } catch (Exception e) { problem = e.Message; continue; }
      foreach (AutomationElement e in found) {
        if (list.Count >= 3000) break;
        try {
          var c = e.Cached; var b = c.BoundingRectangle;
          if (b.IsEmpty || b.Width < 2 || b.Height < 2) continue;
          // Out of view: only what scrolling up or down brings back, not closed menus and other tabs.
          string side = b.Top >= box.B - 2 ? "below" : b.Bottom <= box.T + 2 ? "above" : c.IsOffscreen ? b.Top > (box.T + box.B) / 2 ? "below" : "above" : "";
          if (side != "" && (h != top || !c.IsOffscreen || b.Left >= box.Rt || b.Right <= box.L)) continue;
          // Only the part inside the window can be clicked.
          double l = Math.Max(b.Left, box.L), t = Math.Max(b.Top, box.T), r = Math.Min(b.Right, box.Rt), o = Math.Min(b.Bottom, box.B);
          if (h != top || side != "") { l = b.Left; t = b.Top; r = b.Right; o = b.Bottom; }
          if (r - l < 2 || o - t < 2) continue;
          var value = c.IsPassword ? "" : e.GetCachedPropertyValue(ValuePattern.ValueProperty) as string ?? "";
          var on = e.GetCachedPropertyValue(TogglePattern.ToggleStateProperty);
          list.Add(new Dictionary<string, object> { { "side", side }, { "kind", c.ControlType.ProgrammaticName.Substring(12) }, { "name", Cut(c.Name, 300) }, { "value", Cut(value, 120) }, { "x", (int)((l + r) / 2) }, { "y", (int)((t + o) / 2) }, { "secret", c.IsPassword }, { "enabled", c.IsEnabled }, { "on", on is ToggleState && (ToggleState)on == ToggleState.On } });
          elements.Add(e);
        } catch { }
      }
    }
    hidden = elements.ToArray();
    return list;
  }
  static string Cut(string s, int n) { s = s ?? ""; return s.Length > n ? s.Substring(0, n) : s; }

  static string Picture(R b, double grow) {
    int w = b.Rt - b.L, h = b.B - b.T; if (w < 1 || h < 1) return null;
    using (var full = new Bitmap(w, h)) {
      using (var g = Graphics.FromImage(full)) g.CopyFromScreen(b.L, b.T, 0, 0, full.Size);
      double k = Math.Min(grow, 1600.0 / Math.Max(w, h));
      using (var small = new Bitmap(Math.Max(1, (int)(w * k)), Math.Max(1, (int)(h * k)))) {
        using (var g = Graphics.FromImage(small)) { g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic; g.DrawImage(full, 0, 0, small.Width, small.Height); }
        using (var m = new MemoryStream()) { small.Save(m, System.Drawing.Imaging.ImageFormat.Png); return Convert.ToBase64String(m.ToArray()); }
      }
    }
  }

  // `part`: the middle, width and height of the piece to show in the picture, or null for the whole window.
  public static string Look(string chat, int[] part) {
    var front = GetForegroundWindow(); var windows = new List<object>();
    var all = Windows();
    foreach (var w in all) windows.Add(new Dictionary<string, object> { { "id", w.ToInt64() }, { "title", Title(w) }, { "app", App(w) }, { "small", IsIconic(w) } });
    var seen = new Dictionary<string, object> { { "windows", windows }, { "front", front.ToInt64() } };
    bool browser = System.Text.RegularExpressions.Regex.IsMatch(App(front), "^(chrome|msedge|firefox|brave|opera|vivaldi)$");
    bool own = browser && System.Text.RegularExpressions.Regex.IsMatch(Title(front), chat);
    seen["chat"] = own;
    if (!own && all.Contains(front)) {
      var box = Box(front);
      var items = Items(front, box);
      for (int i = 0; i < 4 && browser && items.Count < 25; i++) { Thread.Sleep(500); items = Items(front, box); } // browsers only start describing their pages when asked
      if (items.Count == 0 && problem != null) throw new Exception(problem);
      seen["items"] = items; seen["box"] = new[] { box.L, box.T, box.Rt, box.B };
      if (part != null) box = new R { L = Math.Max(box.L, part[0] - part[2] / 2), T = Math.Max(box.T, part[1] - part[3] / 2), Rt = Math.Min(box.Rt, part[0] + part[2] / 2), B = Math.Min(box.B, part[1] + part[3] / 2) };
      seen["image"] = Picture(box, part == null ? 1 : 3); // small letters are easier to read when they are made bigger
      if (part != null && seen["image"] == null) throw new Exception("That place is outside the window. Look at the screen again.");
    }
    return new System.Web.Script.Serialization.JavaScriptSerializer { MaxJsonLength = int.MaxValue }.Serialize(seen);
  }

  // Goes on only if the window the model saw is what lies under the point.
  static void Check(IntPtr h, int x, int y) {
    if (!Focus(h)) throw new Exception("That window could not be brought to the front. Look at the screen again.");
    var hit = WindowFromPoint(new P { X = x, Y = y }); var top = GetAncestor(hit, 2);
    if (top != h && !(Pid(top) == Pid(h) && Front(h).Contains(top))) throw new Exception("Another window covers that place. Look at the screen again.");
  }
  public static void Aim(IntPtr h, int x, int y) {
    Check(h, x, y);
    SetCursorPos(x, y); Thread.Sleep(80);
  }
  // Pages move while the model thinks, so the thing it chose is looked up again just before the click.
  public static int[] Find(IntPtr h, string kind, string name, int x, int y) {
    if (!Focus(h)) throw new Exception("That window could not be brought to the front. Look at the screen again.");
    int[] best = null; double near = double.MaxValue;
    for (int round = 0; round < 2; round++) {
      var items = Items(h, Box(h)); int at = -1; near = double.MaxValue;
      for (int n = 0; n < items.Count; n++) {
        var i = (Dictionary<string, object>)items[n];
        if ((string)i["kind"] != kind || (string)i["name"] != name) continue;
        double far = Math.Abs((int)i["x"] - x) + Math.Abs((int)i["y"] - y);
        if (far < near) { near = far; at = n; }
      }
      if (at < 0) break;
      var found = (Dictionary<string, object>)items[at];
      if ((string)found["side"] == "") { best = new[] { (int)found["x"], (int)found["y"] }; break; }
      if (round == 1) throw new Exception("It could not be brought into view. Scroll there.");
      object p; if (!hidden[at].TryGetCurrentPattern(ScrollItemPattern.Pattern, out p)) throw new Exception("It is out of view. Scroll there first.");
      ((ScrollItemPattern)p).ScrollIntoView(); Thread.Sleep(700);
      // Several things can have the same name, so follow this very one to its new place.
      var b = hidden[at].Current.BoundingRectangle; x = (int)(b.Left + b.Width / 2); y = (int)(b.Top + b.Height / 2);
    }
    if (best == null || (name == "" && near > 40)) throw new Exception("That is not on the screen any more. Look at the screen again.");
    return best;
  }
  public static void Click(bool right, int times) {
    uint down = right ? 8u : 2u;
    for (int i = 0; i < times; i++) { mouse_event(down, 0, 0, 0, 0); Thread.Sleep(30); mouse_event(down * 2, 0, 0, 0, 0); Thread.Sleep(50); }
  }
  public static void Wheel(int steps) { for (int i = 0; i < Math.Abs(steps); i++) { mouse_event(0x800, 0, 0, steps > 0 ? -120 : 120, 0); Thread.Sleep(20); } } // browsers cut one big turn short
  // Lets go of keys; 1 is the left mouse button. Also run by itself when the script that held them was stopped.
  public static void Up(int[] codes) { foreach (int c in codes) if (c == 1) mouse_event(4, 0, 0, 0, 0); else Key(c, 2); }
  static void Key(int c, uint how) { keybd_event((byte)c, (byte)MapVirtualKey((uint)c, 0), how | (c >= 33 && c <= 46 ? 1u : 0u), 0); } // arrows and their neighbours are marked, or they count as the number pad
  public static void Drag(IntPtr h, int x, int y, int toX, int toY) {
    Check(h, toX, toY); Aim(h, x, y);
    try {
      mouse_event(2, 0, 0, 0, 0); Thread.Sleep(150);
      for (int i = 1; i <= 25; i++) { SetCursorPos(x + (toX - x) * i / 25, y + (toY - y) * i / 25); Thread.Sleep(20); } // programs only see a drag when the mouse passes the places between
      Thread.Sleep(250);
    } finally { Up(new[] { 1 }); }
  }
  // Gives false when another window came to the front, which must not get the keys.
  public static bool Hold(IntPtr h, int[] codes, int ms) {
    try {
      foreach (int c in codes) Key(c, 0);
      for (var end = DateTime.Now.AddMilliseconds(ms); DateTime.Now < end; Key(codes[codes.Length - 1], 0)) { // a held key repeats
        Thread.Sleep(40);
        if (GetForegroundWindow() != h) return false;
      }
      return true;
    } finally { Up(codes); }
  }
  public static bool Secret() { try { return AutomationElement.FocusedElement.Current.IsPassword; } catch { return false; } }
  public static void Keys(string k) { System.Windows.Forms.SendKeys.SendWait(k); }

  // After opening something: waits for its window and brings it to the front.
  public static bool Fresh(long[] before, int ms) {
    var known = new HashSet<long>(before);
    for (var end = DateTime.Now.AddMilliseconds(ms); DateTime.Now < end; Thread.Sleep(250))
      foreach (var w in Windows()) if (!known.Contains(w.ToInt64())) { Thread.Sleep(700); return Focus(w); }
    return false;
  }
}
'@
[Desk]::Start()
$h = [IntPtr][long]$v.window
$note = ''
$part = $null
if ($v.do -eq 'release') { [Desk]::Up([int[]]$v.codes); return }
if ($v.kind) { $v.x, $v.y = [Desk]::Find($h, $v.kind, $v.name, $v.x, $v.y) }
switch ($v.do) {
  'focus' { if (-not [Desk]::Focus($h)) { throw 'That window could not be brought to the front.' } }
  'click' { [Desk]::Aim($h, $v.x, $v.y); [Desk]::Click($v.right, $v.times) }
  'hover' { [Desk]::Aim($h, $v.x, $v.y) }
  'drag' {
    if ($v.to.kind) { $v.to.x, $v.to.y = [Desk]::Find($h, $v.to.kind, $v.to.name, $v.to.x, $v.to.y) }
    [Desk]::Drag($h, $v.x, $v.y, $v.to.x, $v.to.y)
  }
  'hold' {
    if (-not [Desk]::Focus($h)) { throw 'That window could not be brought to the front.' }
    if (-not [Desk]::Hold($h, [int[]]$v.codes, $v.ms)) { $note = 'Another window came to the front, so the key was let go.' }
  }
  'zoom' { if (-not [Desk]::Focus($h)) { throw 'That window could not be brought to the front.' }; $part = [int[]]@($v.x, $v.y, $v.width, $v.height) }
  'wait' { Start-Sleep -Milliseconds $v.ms }
  'type' {
    [Desk]::Aim($h, $v.x, $v.y); [Desk]::Click($false, 1); Start-Sleep -Milliseconds 250
    if ([Desk]::Secret()) { throw 'Passwords must be typed by the person.' }
    if ($v.clear) { [Desk]::Keys('^a') }
    [Desk]::Keys($v.keys)
  }
  'keys' { if (-not [Desk]::Focus($h)) { throw 'That window could not be brought to the front.' }; [Desk]::Keys($v.keys) }
  'scroll' { [Desk]::Aim($h, $v.x, $v.y); [Desk]::Wheel($v.d) }
  'open' {
    $before = [long[]]@([Desk]::Windows() | ForEach-Object { $_.ToInt64() })
    if ($v.url) {
      # A window of its own, so the person's tabs and this chat are left alone.
      $browser = @("$env:ProgramFiles\Google\Chrome\Application\chrome.exe", "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe", "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe", "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
      if ($browser) { Start-Process $browser -ArgumentList '--new-window', $v.url } else { Start-Process $v.url }
    } else {
      $apps = @(Get-StartApps); $name = $v.name
      $app = @($apps | Where-Object { $_.Name -eq $name }) + @($apps | Where-Object { $_.Name.ToLower().Contains($name.ToLower()) } | Sort-Object { $_.Name.Length }) | Select-Object -First 1
      if (-not $app) { throw "There is no program called $name in the Start menu." }
      Start-Process explorer.exe "shell:AppsFolder\$($app.AppID)"
      $note = "Opened $($app.Name)."
    }
    if (-not [Desk]::Fresh($before, 12000)) { $note += ' No new window came. It may already be open: see the list of windows.' }
  }
}
if ($v.do -ne 'look') { Start-Sleep -Milliseconds $(if ($v.do -eq 'open') { 1500 } else { 800 }) }
"$note`n$([Desk]::Look($v.chat, $part))"
