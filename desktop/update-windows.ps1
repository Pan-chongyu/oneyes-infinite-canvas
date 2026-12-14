param([Parameter(Mandatory=$true)][string]$PlanPath, [switch]$Worker)
$ErrorActionPreference = 'Stop'
$plan = $null
$stage = 'prepare'
$form = $null
$finished = $false
$clock = [Diagnostics.Stopwatch]::StartNew()
$lastProgress = 0
$lastSecond = -1
$action = ''
$stageHistory = [Collections.Generic.List[string]]::new()
function Write-Stage([string]$name) {
    # A single local report per install attempt. Never include raw exceptions or filenames.
    $stageHistory.Add(('{0}s {1}' -f [int]$clock.Elapsed.TotalSeconds, $name))
    try { [IO.File]::WriteAllLines($logFile, $stageHistory) } catch {}
}
function Update-Elapsed {
    $seconds = [int][Math]::Floor($clock.Elapsed.TotalSeconds)
    if ($seconds -ne $script:lastSecond) {
        $script:lastSecond = $seconds
        $elapsed.Text = '已用 {0:00}:{1:00}' -f [Math]::Floor($seconds / 60), ($seconds % 60)
    }
    if (!$script:finished -and !$script:slow -and ($clock.Elapsed.TotalSeconds - $script:lastProgress) -ge 60) {
        $script:slow = $true
        $description.Text = switch ($script:stage) {
            'prepare' { '正在等旧版退出。请切回原窗口，确认没有待保存的项目或对话框。' }
            'integrity' { '校验仍在进行，请检查磁盘是否可用。请勿移动或删除更新包。' }
            'installer' { '安装用时较长，请检查任务栏中是否有系统授权提示。' }
            'version' { '正在确认安装结果，请检查系统是否提示文件被占用。' }
            'launch' { '新版尚未报告就绪，请在任务栏查看应用窗口或启动提示。请勿重复打开。' }
        }
        $hint.Text = '仍在等待，请勿重复启动'
        foreach ($control in ($steps + $links)) { $control.Visible = $false }
        $copy.Visible = $true
        Write-Stage ($script:stage + '-waiting')
    }
}
function Show-Stage([string]$title, [string]$detail, [int]$step, [int]$percent = -1) {
    if ($status.Text -ne $title) { Write-Stage $title }
    $script:lastProgress = $clock.Elapsed.TotalSeconds
    $script:slow = $false
    $copy.Visible = $false
    $copy.Text = '复制诊断'
    $form.Text = $title + ' - OneYes Canvas'
    $status.Text = $title
    $description.Text = $detail
    $hint.Text = if ($step -eq 3) { '界面就绪后自动关闭此窗口' } else { '可最小化等待，完成后自动打开' }
    for ($i = 0; $i -lt $steps.Count; $i++) {
        $steps[$i].Text = $(if ($i -lt $step) { '✓ ' } elseif ($i -eq $step) { '● ' } else { '○ ' }) + @('准备', '校验', '安装', '打开')[$i]
        $steps[$i].ForeColor = if ($i -lt $step) { $positive } elseif ($i -eq $step) { $accent } else { $muted }
        $steps[$i].Visible = $true
        if ($i -lt $links.Count) {
            $links[$i].BackColor = if ($i -lt $step) { $positive } else { $track }
            $links[$i].Visible = $true
        }
    }
    if ($percent -ge 0) {
        $progress.Style = 'Continuous'
        $progress.Value = $percent
        $amount.Text = "$percent%"
    } else {
        $progress.Style = 'Marquee'
        $amount.Text = @('等待退出', '校验中', '安装中', '启动中')[$step]
    }
    $form.Progress($percent)
    $progress.Invalidate()
    Update-Elapsed
    [System.Windows.Forms.Application]::DoEvents()
}
function Wait-Tick {
    Update-Elapsed
    [System.Windows.Forms.Application]::DoEvents()
    Start-Sleep -Milliseconds 50
}
function Get-Issue($errorRecord) {
    $cause = $errorRecord.Exception.GetBaseException()
    $code = if ($cause -is [ComponentModel.Win32Exception]) { $cause.NativeErrorCode } else { $cause.HResult -band 0xffff }
    if ($code -in 39,112) { return 'space' }
    if ($code -in 32,33) { return 'locked' }
    if ($code -in 5,740,1223) { return 'access' }
    return $script:stage
}
function Confirm-Package([IO.FileStream]$stream) {
    $script:stage = 'integrity'
    $detail = '正在核对更新包的完整性，校验通过后才会安装。'
    Show-Stage '正在校验更新包' $detail 1 0
    $hash = [Security.Cryptography.SHA256]::Create()
    try {
        $buffer = New-Object byte[] (1024 * 1024)
        $last = 0
        while (($count = $stream.Read($buffer, 0, $buffer.Length)) -gt 0) {
            [void]$hash.TransformBlock($buffer, 0, $count, $buffer, 0)
            $percent = [int][Math]::Floor($stream.Position / $stream.Length * 100)
            if ($percent -ne $last) { $last = $percent; Show-Stage '正在校验更新包' $detail 1 $percent }
        }
        [void]$hash.TransformFinalBlock($buffer, 0, 0)
        if ([BitConverter]::ToString($hash.Hash).Replace('-', '') -ne $plan.sha256) { throw 'Invalid installer hash' }
    } finally { $hash.Dispose() }
}
function Invoke-Installer {
    $script:stage = 'installer'
    Show-Stage '正在安装新版' '正在启动安装程序，如有系统授权提示，请确认后继续。' 2
    if (Test-Path -LiteralPath $plan.executable -PathType Leaf) {
        # Read plus exclusive sharing detects a running instance without writing the program.
        $probe = [IO.File]::Open($plan.executable, 'Open', 'Read', 'None')
        $probe.Dispose()
    }
    $id = [Guid]::NewGuid().ToString('N')
    $signals = @{}
    try {
        foreach ($name in @('started', 'shortcuts', 'space')) {
            $signals[$name] = [Threading.EventWaitHandle]::new($false, 'AutoReset', "Local\OneYesCanvas-$id-$name")
        }
        $env:ONEYES_CANVAS_OTA_EVENT = $id
        # /D must be the last argument, including spaces in the destination.
        $installer = Start-Process -FilePath $plan.file -ArgumentList @('/S', '--updated', ('/D=' + $plan.destination)) -WorkingDirectory (Split-Path -LiteralPath $PlanPath) -WindowStyle Hidden -PassThru
        $finishing = $false
        while (!$installer.HasExited) {
            if (!$finishing -and $signals.started.WaitOne(0)) {
                Show-Stage '正在安装新版' '正在解压并替换程序文件，画布和设置会保留。' 2
                Write-Stage 'package-started'
            }
            if (!$finishing -and $signals.shortcuts.WaitOne(0)) {
                $finishing = $true
                Show-Stage '正在刷新快捷方式' '程序文件已写入，正在更新桌面和开始菜单图标。' 2
            }
            Wait-Tick
        }
        $installer.WaitForExit()
        if ($signals.space.WaitOne(0) -or $installer.ExitCode -eq 112) { $script:issue = 'space'; throw 'Insufficient space' }
        if ($installer.ExitCode -ne 0) {
            if ($installer.ExitCode -eq 1223) { $script:issue = 'access' }
            throw 'Installer failed'
        }
        Write-Stage 'installer-complete'
    } finally {
        Remove-Item Env:ONEYES_CANVAS_OTA_EVENT -ErrorAction SilentlyContinue
        foreach ($eventHandle in $signals.Values) { $eventHandle.Dispose() }
    }
}
function Open-NewVersion {
    $script:stage = 'version'
    Show-Stage '正在确认安装版本' '正在核对已安装程序的版本。' 3
    $installed = (Get-Item -LiteralPath $plan.executable).VersionInfo.ProductVersion -replace '\+.*$', ''
    if ($installed -ne $plan.version -and $installed -ne ($plan.version + '.0')) { throw 'Installed version mismatch' }
    $script:stage = 'launch'
    Show-Stage '正在打开新版' '正在加载工作台和本地画布。' 3
    # The new process may read its startup markers before this worker sees the ready file.
    Remove-Item -LiteralPath $plan.errorFile -Force -ErrorAction SilentlyContinue
    $opened = Start-Process -FilePath $plan.executable -ArgumentList '--oneyes-updated' -WorkingDirectory $plan.destination -PassThru
    Write-Stage 'process-started'
    while (!(Test-Path -LiteralPath $plan.ack)) {
        if ($opened.HasExited) { throw 'Application exited before it was ready' }
        Wait-Tick
    }
}
try {
    $plan = Get-Content -LiteralPath $PlanPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if (!(Test-Path -LiteralPath $plan.file -PathType Leaf) -or !(Test-Path -LiteralPath $plan.executable -PathType Leaf)) { throw 'Missing update files' }
    if ($plan.version -notmatch '^\d+\.\d+\.\d+$' -or $plan.sha256 -notmatch '^[a-f0-9]{64}$') { throw 'Invalid update plan' }
    $readyFile = Join-Path (Split-Path -LiteralPath $PlanPath) 'install-ready'
    $logFile = Join-Path (Split-Path -LiteralPath $plan.errorFile) 'install-diagnostic.txt'
    if (!$Worker) {
        # Start-Process creates an independent worker with no console. A directly spawned
        # PowerShell inherits the app's console lifetime and can die at app exit.
        $child = Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList @('-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $PSCommandPath + '"'), '-PlanPath', ('"' + $PlanPath + '"'), '-Worker') -WorkingDirectory (Split-Path -LiteralPath $plan.errorFile) -WindowStyle Hidden -PassThru
        while (!$child.HasExited -and !(Test-Path -LiteralPath $readyFile)) { Start-Sleep -Milliseconds 50 }
        if (!(Test-Path -LiteralPath $readyFile)) { throw 'Worker failed to start' }
        [Console]::Out.WriteLine('ONEYES_UPDATE_READY')
        exit 0
    }
    Add-Type -AssemblyName System.Windows.Forms, System.Drawing
    Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;
using System.Windows.Forms;
// ITaskbarList3's inherited methods must precede its two progress methods in COM order.
[ComImport, Guid("EA1AFB91-9E28-4B86-90E9-9E9F8A5EEFAF"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface ITaskbarProgress {
    void HrInit();
    void AddTab(IntPtr hwnd);
    void DeleteTab(IntPtr hwnd);
    void ActivateTab(IntPtr hwnd);
    void SetActiveAlt(IntPtr hwnd);
    void MarkFullscreenWindow(IntPtr hwnd, [MarshalAs(UnmanagedType.Bool)] bool fullScreen);
    void SetProgressValue(IntPtr hwnd, ulong completed, ulong total);
    void SetProgressState(IntPtr hwnd, uint state);
}
public class CanvasUpdateWindow : Form {
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int RegisterWindowMessage(string name);
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr mode);
    static readonly int taskbarReady = RegisterWindowMessage("TaskbarButtonCreated");
    ITaskbarProgress taskbar;
    int current = -1;
    public static void EnableDpi() {
        try { SetThreadDpiAwarenessContext((IntPtr)(-4)); } catch (EntryPointNotFoundException) {}
    }
    public void Progress(int percent) {
        current = percent;
        if (taskbar == null) return;
        try {
            if (percent >= 0) {
                taskbar.SetProgressState(Handle, 2);
                taskbar.SetProgressValue(Handle, (ulong)percent, 100);
            } else taskbar.SetProgressState(Handle, percent == -2 ? 4u : 1u);
        } catch (COMException) { taskbar = null; }
    }
    void AttachTaskbar() {
        // Explorer may be absent, restarting or on a different desktop. Never block installation on it.
        try {
            var type = Type.GetTypeFromCLSID(new Guid("56FDF344-FD6D-11d0-958A-006097C9A090"));
            taskbar = (ITaskbarProgress)Activator.CreateInstance(type);
            taskbar.HrInit();
            Progress(current);
        } catch (Exception) { taskbar = null; }
    }
    [DllImport("user32.dll")] static extern bool AnimateWindow(IntPtr hwnd, int duration, int flags);
    public void Finish() {
        // Cross-fade only after the new UI is ready. No extra timer on the launch path.
        Refresh();
        if (WindowState != FormWindowState.Minimized && CanvasUpdateProgress.MotionEnabled())
            AnimateWindow(Handle, 240, 0x90000);
        Close();
    }
    [DllImport("user32.dll")] static extern bool ReleaseCapture();
    [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr h, int msg, IntPtr w, IntPtr l);
    [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr h, int attr, ref int value, int size);
    protected override CreateParams CreateParams { get { var p = base.CreateParams; p.Style |= 0xA0000; return p; } }
    public void DragHeader() { ReleaseCapture(); SendMessage(Handle, 0xA1, (IntPtr)2, IntPtr.Zero); }
    protected override void OnHandleCreated(EventArgs e) {
        base.OnHandleCreated(e);
        int round = 2; DwmSetWindowAttribute(Handle, 33, ref round, 4);
    }
    protected override void WndProc(ref Message m) {
        // Preserve system move/menu/minimize while keeping one continuous client surface.
        if (m.Msg == taskbarReady) AttachTaskbar();
        if (m.Msg == 0xA3) return;
        base.WndProc(ref m);
        if (m.Msg == 0x84 && m.Result == (IntPtr)1) {
            var point = PointToClient(new Point(unchecked((short)m.LParam.ToInt64()), unchecked((short)(m.LParam.ToInt64() >> 16))));
            if (point.Y < 38 * DeviceDpi / 96 && point.X >= 80 * DeviceDpi / 96) m.Result = (IntPtr)2;
        }
    }
}
public class CanvasWindowButton : Button {
    bool hovered;
    public string Kind { get; set; }
    public Color CircleColor { get; set; }
    public CanvasWindowButton() { SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer, true); }
    protected override void OnMouseEnter(EventArgs e) { hovered = true; Invalidate(); base.OnMouseEnter(e); }
    protected override void OnMouseLeave(EventArgs e) { hovered = false; Invalidate(); base.OnMouseLeave(e); }
    protected override void OnPaint(PaintEventArgs e) {
        var g = e.Graphics; g.Clear(BackColor); g.SmoothingMode = SmoothingMode.AntiAlias;
        float scale = DeviceDpi / 96f, size = 12 * scale, x = (Width - size) / 2, y = (Height - size) / 2;
        using (var fill = new SolidBrush(CircleColor)) using (var edge = new Pen(Color.FromArgb(45, ForeColor), scale)) {
            g.FillEllipse(fill, x, y, size, size); g.DrawEllipse(edge, x, y, size, size);
        }
        if (Enabled && (hovered || (Focused && ShowFocusCues) || SystemInformation.HighContrast)) using (var pen = new Pen(ForeColor, scale)) {
            if (Kind == "close") { g.DrawLine(pen, x + size * .3f, y + size * .3f, x + size * .7f, y + size * .7f); g.DrawLine(pen, x + size * .7f, y + size * .3f, x + size * .3f, y + size * .7f); }
            else g.DrawLine(pen, x + size * .25f, y + size * .5f, x + size * .75f, y + size * .5f);
        }
        if (Focused && ShowFocusCues) using (var focus = new Pen(SystemColors.Highlight, scale)) g.DrawEllipse(focus, x - 3 * scale, y - 3 * scale, size + 6 * scale, size + 6 * scale);
    }
}
public class CanvasUpdateLogo : PictureBox {
    readonly Timer pulse = new Timer();
    readonly System.Diagnostics.Stopwatch clock = System.Diagnostics.Stopwatch.StartNew();
    public bool Success { get; set; }
    public bool Failed { get; set; }
    public Color BadgeColor { get; set; }
    public CanvasUpdateLogo() {
        DoubleBuffered = true;
        pulse.Interval = 40;
        pulse.Tick += delegate { if (Visible && !Failed && !Success) Invalidate(); };
        if (CanvasUpdateProgress.MotionEnabled()) pulse.Start();
    }
    protected override void OnPaint(PaintEventArgs e) {
        var g = e.Graphics;
        g.Clear(BackColor);
        g.SmoothingMode = SmoothingMode.AntiAlias;
        float scale = Width / 48f;
        if (Success || Failed) {
            using (var fill = new SolidBrush(BadgeColor)) using (var pen = new Pen(BackColor, 3 * scale)) {
                g.FillEllipse(fill, 4*scale, 4*scale, 40*scale, 40*scale);
                pen.StartCap = pen.EndCap = LineCap.Round;
                if (Success) g.DrawLines(pen, new [] { new PointF(15*scale,24*scale), new PointF(21*scale,30*scale), new PointF(33*scale,18*scale) });
                else { g.DrawLine(pen,24*scale,14*scale,24*scale,26*scale); g.DrawLine(pen,24*scale,33*scale,24*scale,33.2f*scale); }
            }
        } else if (Image != null) {
            float pad = pulse.Enabled ? (float)(1 + Math.Cos(clock.Elapsed.TotalSeconds * Math.PI)) * scale : 0;
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.DrawImage(Image, pad, pad, Width - 2*pad, Height - 2*pad);
        }
    }
    protected override void Dispose(bool disposing) { if (disposing) pulse.Dispose(); base.Dispose(disposing); }
}
public class CanvasUpdateProgress : ProgressBar {
    readonly Timer animation = new Timer();
    readonly System.Diagnostics.Stopwatch clock = System.Diagnostics.Stopwatch.StartNew();
    readonly bool animate;
    [DllImport("user32.dll")] static extern bool SystemParametersInfo(int action, int param, out bool value, int flags);
    public Color TrackColor { get; set; }
    public static bool MotionEnabled() { bool enabled; return !SystemInformation.HighContrast && (!SystemParametersInfo(0x1042, 0, out enabled, 0) || enabled); }
    public CanvasUpdateProgress() {
        SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer, true);
        animate = MotionEnabled();
        animation.Interval = 40;
        animation.Tick += delegate { if (Visible && Style == ProgressBarStyle.Marquee) Invalidate(); };
        if (animate) animation.Start();
    }
    static void Fill(Graphics g, Color color, RectangleF rect) {
        if (rect.Width <= 0 || rect.Height <= 0) return;
        float size = Math.Min(rect.Height, rect.Width);
        using (var shape = new GraphicsPath()) using (var brush = new SolidBrush(color)) {
            shape.AddArc(rect.X, rect.Y, size, rect.Height, 90, 180);
            shape.AddArc(rect.Right - size, rect.Y, size, rect.Height, 270, 180);
            shape.CloseFigure(); g.FillPath(brush, shape);
        }
    }
    protected override void OnPaint(PaintEventArgs e) {
        e.Graphics.Clear(BackColor); e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
        Fill(e.Graphics, TrackColor, new RectangleF(0, 0, Width, Height));
        if (Style == ProgressBarStyle.Marquee) {
            float width = Width * .32f;
            float left = animate ? (float)(clock.Elapsed.TotalSeconds % 1.8 / 1.8) * (Width + width) - width : (Width - width) / 2;
            Fill(e.Graphics, ForeColor, new RectangleF(left, 0, width, Height));
        } else Fill(e.Graphics, ForeColor, new RectangleF(0, 0, Width * (float)Value / Maximum, Height));
    }
    protected override void Dispose(bool disposing) { if (disposing) animation.Dispose(); base.Dispose(disposing); }
}
'@
    [CanvasUpdateWindow]::EnableDpi()
    [System.Windows.Forms.Application]::EnableVisualStyles()
    $form = New-Object CanvasUpdateWindow
    $form.SuspendLayout()
    $form.AutoScaleDimensions = [System.Drawing.SizeF]::new(96, 96)
    $form.AutoScaleMode = 'Dpi'
    $form.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 9)
    $form.ClientSize = New-Object System.Drawing.Size(432, 278)
    $form.FormBorderStyle = 'None'
    $form.StartPosition = 'CenterScreen'
    $form.MaximizeBox = $false
    $form.AccessibleName = 'OneYes Canvas 更新进度'
    $dark = (Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize' -Name AppsUseLightTheme -ErrorAction SilentlyContinue).AppsUseLightTheme -eq 0
    function Get-ThemeColor([string]$light, [string]$night) {
        [Drawing.ColorTranslator]::FromHtml($(if ($dark) { $night } else { $light }))
    }
    $form.BackColor = Get-ThemeColor '#f7f7f9' '#252527'
    $form.ForeColor = Get-ThemeColor '#1d1d1f' '#f5f5f7'
    $muted = Get-ThemeColor '#606168' '#c2c2ca'
    $accent = Get-ThemeColor '#005ec8' '#77b8ff'
    $positive = Get-ThemeColor '#14794d' '#68d99b'
    $negative = Get-ThemeColor '#b92b24' '#ff837a'
    $track = Get-ThemeColor '#dadbe0' '#48484e'
    if ([System.Windows.Forms.SystemInformation]::HighContrast) {
        $form.BackColor = [System.Drawing.SystemColors]::Window; $form.ForeColor = [System.Drawing.SystemColors]::WindowText
        $muted = $positive = $negative = $form.ForeColor
        $accent = [System.Drawing.SystemColors]::Highlight; $track = [System.Drawing.SystemColors]::GrayText
    }
    try { $form.Icon = New-Object System.Drawing.Icon($plan.icon) } catch { $form.Icon = [System.Drawing.Icon]::ExtractAssociatedIcon($plan.executable) }
    $logo = New-Object CanvasUpdateLogo
    $logo.SetBounds(192, 37, 48, 48)
    $logoStream = [System.IO.MemoryStream]::new([System.IO.File]::ReadAllBytes($plan.logo))
    $logo.Image = [System.Drawing.Image]::FromStream($logoStream)
    $heading = New-Object System.Windows.Forms.Label
    $heading.SetBounds(96, 8, 240, 22)
    $heading.TextAlign = 'MiddleCenter'
    $heading.Font = New-Object System.Drawing.Font('Segoe UI', 9, [System.Drawing.FontStyle]::Bold)
    $heading.Text = 'OneYes Canvas'
    $version = New-Object System.Windows.Forms.Label
    $version.SetBounds(20, 119, 392, 20)
    $version.TextAlign = 'MiddleCenter'
    $version.ForeColor = $muted
    $version.Font = New-Object System.Drawing.Font('Segoe UI', 9)
    $version.Text = if ($plan.currentVersion -match '^\d+\.\d+\.\d+$') { 'v' + $plan.currentVersion + '   →   v' + $plan.version } else { 'v' + $plan.version }
    $minimize = New-Object CanvasWindowButton
    $close = New-Object CanvasWindowButton
    $zoom = New-Object CanvasWindowButton
    $close.SetBounds(8, 8, 24, 24)
    $minimize.SetBounds(32, 8, 24, 24)
    $zoom.SetBounds(56, 8, 24, 24)
    $close.Kind = 'close'; $minimize.Kind = 'minimize'
    $close.CircleColor = [System.Drawing.ColorTranslator]::FromHtml('#ff5f57')
    $minimize.CircleColor = [System.Drawing.ColorTranslator]::FromHtml('#febc2e')
    $zoom.CircleColor = $track; $zoom.Enabled = $false; $zoom.TabStop = $false
    $zoom.AccessibleName = '最大化（不可用）'
    $minimize.Text = [char]0xE921; $close.Text = [char]0xE8BB; $zoom.Text = [char]0xE922
    $minimize.AccessibleName = '最小化'; $close.AccessibleName = '最小化到任务栏，继续更新'
    $close.TabIndex = 0; $minimize.TabIndex = 1
    foreach ($button in @($minimize, $close, $zoom)) {
        $button.FlatStyle = 'Flat'; $button.FlatAppearance.BorderSize = 0
        $button.BackColor = $form.BackColor; $button.ForeColor = [System.Drawing.Color]::FromArgb(80, 45, 32)
        if ([System.Windows.Forms.SystemInformation]::HighContrast) { $button.CircleColor = [System.Drawing.SystemColors]::ButtonFace; $button.ForeColor = $form.ForeColor }
    }
    $minimize.Add_Click({ $form.WindowState = 'Minimized' })
    $close.Add_Click({ $form.Close() })
    $tooltip = New-Object System.Windows.Forms.ToolTip
    $tooltip.SetToolTip($minimize, '最小化到任务栏')
    $tooltip.SetToolTip($close, '最小化到任务栏，更新会继续')
    $heading.Add_MouseDown({ param($sender, $event) if ($event.Button -eq 'Left') { $form.DragHeader() } })
    $status = New-Object System.Windows.Forms.Label
    $status.SetBounds(20, 90, 392, 29)
    $status.TextAlign = 'MiddleCenter'
    $status.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 13, [System.Drawing.FontStyle]::Bold)
    $description = New-Object System.Windows.Forms.Label
    $description.SetBounds(24, 140, 384, 39)
    $description.TextAlign = 'MiddleCenter'
    $description.ForeColor = $muted
    $progress = New-Object CanvasUpdateProgress
    $progress.SetBounds(30, 186, 372, 5)
    $progress.BackColor = $form.BackColor; $progress.ForeColor = $accent; $progress.TrackColor = $track
    $progress.AccessibleName = '更新进度'
    $amount = New-Object System.Windows.Forms.Label
    $amount.SetBounds(307, 198, 95, 22)
    $amount.TextAlign = 'MiddleRight'
    $amount.ForeColor = $accent
    $elapsed = New-Object System.Windows.Forms.Label
    $elapsed.SetBounds(306, 8, 107, 22)
    $elapsed.TextAlign = 'MiddleRight'
    $elapsed.ForeColor = $muted
    $elapsed.Add_MouseDown({ param($sender, $event) if ($event.Button -eq 'Left') { $form.DragHeader() } })
    $hint = New-Object System.Windows.Forms.Label
    $hint.SetBounds(30, 198, 275, 22)
    $hint.TextAlign = 'MiddleLeft'
    $hint.ForeColor = $muted
    $steps = @(0..3 | ForEach-Object {
        $label = New-Object System.Windows.Forms.Label
        $label.SetBounds((28 + 104 * $_), 232, 64, 24)
        $label.TextAlign = 'MiddleCenter'
        $label
    })
    $links = @(0..2 | ForEach-Object {
        $line = New-Object System.Windows.Forms.Panel
        $line.SetBounds((94 + 104 * $_), 244, 36, 1)
        $line
    })
    function New-ActionButton([int]$left, [string]$text, [int]$tab) {
        $button = New-Object System.Windows.Forms.Button
        $button.SetBounds($left, 226, 112, 32)
        $button.Text = $text
        $button.TabIndex = $tab
        $button.Visible = $false
        $button.UseVisualStyleBackColor = $false
        $button.FlatStyle = 'Flat'
        $button.FlatAppearance.BorderColor = $track
        $button.Cursor = [Windows.Forms.Cursors]::Hand
        $button
    }
    $copy = New-ActionButton 30 '复制诊断' 4
    $back = New-ActionButton 160 '返回应用' 3
    $retry = New-ActionButton 290 '重新安装' 2
    $retry.FlatAppearance.BorderSize = 0
    $retry.BackColor = $accent
    $retry.ForeColor = $form.BackColor
    $copy.Add_Click({
        try {
            $summary = 'OneYes Canvas · Windows · ' + $version.Text + [Environment]::NewLine + ($stageHistory -join [Environment]::NewLine)
            [Windows.Forms.Clipboard]::SetText($summary)
            $copy.Text = '已复制'
        } catch { $copy.Text = '复制失败，再试' }
    })
    $back.Add_Click({ $script:action = 'back' })
    $retry.Add_Click({ $script:action = $retry.Tag })
    $form.Controls.AddRange(@($logo, $heading, $version, $close, $minimize, $zoom, $status, $description, $progress, $amount, $elapsed, $hint, $back, $copy, $retry) + $steps + $links)
    $form.Add_FormClosing({ param($sender, $event)
        if (!$script:finished) { $event.Cancel = $true; $sender.WindowState = 'Minimized' }
    })
    $form.ResumeLayout($true)
    $form.Show()
    Show-Stage '正在关闭旧版' '正在等待原窗口保存并退出，请先完成未处理的保存提示。' 0
    [IO.File]::WriteAllText($readyFile, (@{ pid = $PID; window = $form.Handle.ToInt64() } | ConvertTo-Json -Compress))
    $parent = Get-Process -Id $plan.parentPid -ErrorAction SilentlyContinue
    while ($parent -and !$parent.HasExited) { Wait-Tick }
    $action = 'install'
    while ($form.Visible) {
        $issue = ''
        $finished = $false
        $back.Visible = $retry.Visible = $copy.Visible = $false
        $logo.Failed = $false
        $logo.Invalidate()
        $progress.Visible = $true
        $status.ForeColor = $form.ForeColor
        $close.AccessibleName = '最小化到任务栏，继续更新'
        $tooltip.SetToolTip($close, '最小化到任务栏，更新会继续')
        try {
            if ($action -eq 'install') {
                # Block replacement or writes between verifying the signed hash and starting NSIS.
                $stage = 'integrity'
                $stream = [IO.File]::OpenRead($plan.file)
                try {
                    Confirm-Package $stream
                    Invoke-Installer
                } finally { $stream.Dispose() }
            }
            Open-NewVersion
            $finished = $true
            $logo.BadgeColor = $positive
            $logo.Success = $true
            $logo.Invalidate()
            $progress.ForeColor = $positive
            Show-Stage '更新完成' '新版已打开，可以继续创作。' 4 100
            $hint.Text = '已完成全部步骤'
            $form.Finish()
            break
        } catch {
            if (!$issue) { $issue = Get-Issue $_ }
            Write-Stage ("windows-" + $issue)
            try { [IO.File]::WriteAllText($plan.errorFile, "windows-" + $issue) } catch {}
            $finished = $true
            $form.Text = '更新未完成 - OneYes Canvas'
            $status.Text = if ($stage -eq 'launch') { '新版已安装，启动未完成' } else { '更新未完成' }
            $description.Text = switch ($issue) {
                'integrity' { '更新包校验未通过，未执行安装。请重新下载更新包。' }
                'space' { '磁盘空间不足。请释放系统盘和安装盘空间后重试。' }
                'locked' { '文件正在使用。请关闭其他 OneYes Canvas 窗口后再试。' }
                'access' { '系统授权未完成或文件不可访问。请检查权限后再试。' }
                'installer' { '安装程序未能完成。请确认系统授权和安装目录权限，再重新安装。' }
                'version' { '未检测到目标版本。请检查安装目录权限，再重新安装。' }
                'launch' { '程序文件已更新。请重新打开应用，无需再次安装。' }
                default { '请检查安装目录权限和磁盘空间后重试。' }
            }
            $logo.Failed = $true
            $logo.BadgeColor = $negative
            $logo.Invalidate()
            $form.Progress(-2)
            $progress.Style = 'Continuous'
            $progress.Visible = $false
            $amount.Text = ''
            foreach ($control in ($steps + $links)) { $control.Visible = $false }
            $hint.Text = '本地画布和账户设置已保留'
            $copy.Text = '复制诊断'
            $copy.Visible = $true
            $back.Visible = ($stage -ne 'launch') -and (Test-Path -LiteralPath $plan.executable -PathType Leaf)
            $retry.Tag = if ($stage -eq 'launch') { 'launch' } elseif ($issue -eq 'integrity') { 'download' } else { 'install' }
            $retry.Text = switch ($retry.Tag) { 'launch' { '重新打开' } 'download' { '重新下载' } default { '重新安装' } }
            $retry.Visible = $true
            $close.AccessibleName = '关闭此提示'
            $tooltip.SetToolTip($close, '关闭此提示')
            $form.WindowState = 'Normal'
            $form.Activate()
            [void]$retry.Focus()
            $action = ''
            while ($form.Visible -and !$action) {
                [Windows.Forms.Application]::DoEvents()
                if ($action -in 'back','download') {
                    try {
                        $argsForApp = if ($action -eq 'download') { '--oneyes-recheck-update' } else { '--oneyes-update-failed' }
                        Start-Process -FilePath $plan.executable -WorkingDirectory $plan.destination -ArgumentList $argsForApp
                        $form.Close()
                    } catch {
                        $action = ''
                        $description.Text = '无法打开应用。请从开始菜单打开，或从应用中心覆盖安装新版。'
                    }
                }
                Start-Sleep -Milliseconds 50
            }
            if (!$form.Visible) { exit 1 }
        }
    }
} catch {
    if ($plan) { try { [IO.File]::WriteAllText($plan.errorFile, "windows-" + $stage) } catch {} }
    exit 1
} finally {
    if ($form) { $form.Dispose() }
    if ($logoStream) { $logoStream.Dispose() }
    if ($tooltip) { $tooltip.Dispose() }
}
