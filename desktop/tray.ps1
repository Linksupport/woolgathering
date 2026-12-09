# woolgathering Windows System Tray Host (Zero-dependency PowerShell 5.1 / .NET WinForms)
# Pure ASCII source with runtime Unicode decoding so Windows PowerShell 5.1 renders
# Chinese menu labels cleanly across all codepages while keeping UTF-8 w/o BOM + LF.

param(
    [switch]$Silent
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

function Decode-U([string]$Text) {
    return [regex]::Replace($Text, '\\u([0-9a-fA-F]{4})', {
        param($m)
        [char][int]('0x' + $m.Groups[1].Value)
    })
}

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ProjectRoot = Split-Path -Parent $ScriptDir
$LauncherScript = Join-Path $ProjectRoot 'src\desktop\launcher.js'
$VbsPath = Join-Path $ScriptDir 'woolgathering.vbs'

$WgHome = if ($env:WOOLGATHERING_HOME) { $env:WOOLGATHERING_HOME } else { Join-Path $env:USERPROFILE '.woolgathering' }
$RuntimeDir = Join-Path $WgHome 'runtime'
$InstanceLockPath = Join-Path $RuntimeDir 'instance.json'
$LogFilePath = Join-Path $WgHome 'logs\woolgathering.log'
$ProfileDir = Join-Path $RuntimeDir 'app-profile'
$RunRegPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$RunRegName = 'woolgathering'

function Get-NodeExecutable {
    $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) { return $cmd.Source }
    $cmd2 = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd2 -and $cmd2.Source) { return $cmd2.Source }
    return 'node'
}

function Get-AppBrowser {
    $roots = @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:LOCALAPPDATA) | Where-Object { $_ -and $_.Trim().Length -gt 0 }
    $rels = @(
        'Microsoft\Edge\Application\msedge.exe',
        'Google\Chrome\Application\chrome.exe',
        'BraveSoftware\Brave-Browser\Application\brave.exe'
    )
    foreach ($rel in $rels) {
        foreach ($root in $roots) {
            $candidate = Join-Path $root $rel
            if (Test-Path -LiteralPath $candidate) { return $candidate }
        }
    }
    return $null
}

function Get-ActiveUrl {
    try {
        if (Test-Path -LiteralPath $InstanceLockPath) {
            $data = Get-Content -LiteralPath $InstanceLockPath -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($data -and $data.url) { return [string]$data.url }
        }
    } catch {}
    try {
        $settingsPath = Join-Path $WgHome 'settings.json'
        if (Test-Path -LiteralPath $settingsPath) {
            $s = Get-Content -LiteralPath $settingsPath -Raw -Encoding UTF8 | ConvertFrom-Json
            $h = if ($s.server.bindHost) { [string]$s.server.bindHost } else { '127.0.0.1' }
            $p = if ($s.server.port) { [int]$s.server.port } else { 3399 }
            return "http://${h}:${p}"
        }
    } catch {}
    return 'http://127.0.0.1:3399'
}

function Open-AppWindow([string]$Url) {
    $browser = Get-AppBrowser
    if ($browser) {
        if (-not (Test-Path -LiteralPath $ProfileDir)) {
            New-Item -ItemType Directory -Path $ProfileDir -Force | Out-Null
        }
        $argLine = @(
            "--app=`"$Url`"",
            "--user-data-dir=`"$ProfileDir`"",
            '--window-size=1220,820',
            '--disable-extensions',
            '--disable-sync',
            '--disable-features=msImplicitSignIn,msEdgeAccountConsistency',
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-default-apps'
        ) -join ' '
        Start-Process -FilePath $browser -ArgumentList $argLine | Out-Null
    } else {
        Start-Process $Url | Out-Null
    }
}

function Test-AutostartEnabled {
    try {
        $prop = Get-ItemProperty -Path $RunRegPath -Name $RunRegName -ErrorAction SilentlyContinue
        return ($null -ne $prop -and [string]::IsNullOrWhiteSpace([string]$prop.$RunRegName) -eq $false)
    } catch {
        return $false
    }
}

function Set-AutostartState([bool]$Enable) {
    if ($Enable) {
        $cmd = "wscript.exe //nologo `"$VbsPath`" -Silent"
        if (-not (Test-Path -Path $RunRegPath)) {
            New-Item -Path $RunRegPath -Force | Out-Null
        }
        Set-ItemProperty -Path $RunRegPath -Name $RunRegName -Value $cmd
    } else {
        Remove-ItemProperty -Path $RunRegPath -Name $RunRegName -ErrorAction SilentlyContinue
    }
}

function New-TrayIcon {
    $bmp = New-Object System.Drawing.Bitmap(32, 32)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $rect = New-Object System.Drawing.Rectangle(1, 1, 30, 30)
    $brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
        $rect,
        [System.Drawing.Color]::FromArgb(255, 59, 130, 246),
        [System.Drawing.Color]::FromArgb(255, 34, 197, 94),
        45.0
    )
    $g.FillEllipse($brush, $rect)
    $font = New-Object System.Drawing.Font('Segoe UI', 11, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
    $sf = New-Object System.Drawing.StringFormat
    $sf.Alignment = [System.Drawing.StringAlignment]::Center
    $sf.LineAlignment = [System.Drawing.StringAlignment]::Center
    $textBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 11, 16, 23))
    $g.DrawString('WG', $font, $textBrush, (New-Object System.Drawing.RectangleF(0, 0, 32, 32)), $sf)
    $g.Dispose()
    $brush.Dispose()
    $font.Dispose()
    $sf.Dispose()
    $textBrush.Dispose()
    $hIcon = $bmp.GetHicon()
    $icon = [System.Drawing.Icon]::FromHandle($hIcon)
    return @{ Icon = $icon; Bitmap = $bmp; Handle = $hIcon }
}

# Single-instance tray mutex: if already running, open app window and exit cleanly.
$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, 'Local\woolgathering_desktop_tray', [ref]$createdNew)
if (-not $createdNew) {
    if (-not $Silent) {
        Open-AppWindow (Get-ActiveUrl)
    }
    $mutex.Dispose()
    exit 0
}

$script:ChildProcess = $null

function Start-BackendProcess {
    $nodeExe = Get-NodeExecutable
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $nodeExe
    $psi.Arguments = "`"$LauncherScript`" --no-window --tray-managed"
    $psi.WorkingDirectory = $ProjectRoot
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $false
    $psi.RedirectStandardError = $false
    $proc = New-Object System.Diagnostics.Process
    $proc.StartInfo = $psi
    [void]$proc.Start()
    $script:ChildProcess = $proc
}

function Stop-BackendProcess {
    $proc = $script:ChildProcess
    $script:ChildProcess = $null
    if ($null -eq $proc) { return }
    try {
        if (-not $proc.HasExited) {
            try { $proc.StandardInput.Close() } catch {}
            if (-not $proc.WaitForExit(3500)) {
                try { $proc.Kill() } catch {}
                try { [void]$proc.WaitForExit(1500) } catch {}
            }
        }
    } catch {} finally {
        try { $proc.Dispose() } catch {}
    }
}

function Wait-HealthReady([int]$TimeoutMs = 8000) {
    $deadline = [DateTime]::UtcNow.AddMilliseconds($TimeoutMs)
    while ([DateTime]::UtcNow -lt $deadline) {
        $url = Get-ActiveUrl
        try {
            $res = Invoke-WebRequest -Uri "$url/health" -TimeoutSec 1 -UseBasicParsing -ErrorAction Stop
            if ($res.StatusCode -eq 200) { return $url }
        } catch {}
        Start-Sleep -Milliseconds 200
    }
    return (Get-ActiveUrl)
}

try {
    Start-BackendProcess
    $readyUrl = Wait-HealthReady 8000

    $iconRes = New-TrayIcon
    $notifyIcon = New-Object System.Windows.Forms.NotifyIcon
    $notifyIcon.Icon = $iconRes.Icon
    $notifyIcon.Text = 'woolgathering'
    $notifyIcon.Visible = $true

    $menu = New-Object System.Windows.Forms.ContextMenuStrip

    $itemOpen = New-Object System.Windows.Forms.ToolStripMenuItem (Decode-U '\u6253\u5f00\u63a7\u5236\u53f0 (woolgathering)')
    $itemOpen.Font = New-Object System.Drawing.Font($itemOpen.Font, [System.Drawing.FontStyle]::Bold)
    $itemOpen.Add_Click({ Open-AppWindow (Get-ActiveUrl) })

    $itemCopy = New-Object System.Windows.Forms.ToolStripMenuItem (Decode-U '\u590d\u5236\u7f51\u5173\u5730\u5740 (/v1)')
    $itemCopy.Add_Click({
        $gw = "$(Get-ActiveUrl)/v1"
        [System.Windows.Forms.Clipboard]::SetText($gw)
        $notifyIcon.ShowBalloonTip(2000, 'woolgathering', (Decode-U '\u5df2\u590d\u5236\u7f51\u5173\u5730\u5740: ') + $gw, [System.Windows.Forms.ToolTipIcon]::Info)
    })

    $itemLogs = New-Object System.Windows.Forms.ToolStripMenuItem (Decode-U '\u67e5\u770b\u8fd0\u884c\u65e5\u5fd7')
    $itemLogs.Add_Click({
        if (Test-Path -LiteralPath $LogFilePath) {
            Start-Process notepad.exe -ArgumentList "`"$LogFilePath`"" | Out-Null
        } else {
            $notifyIcon.ShowBalloonTip(2000, 'woolgathering', (Decode-U '\u6682\u65e0\u65e5\u5fd7\u6587\u4ef6'), [System.Windows.Forms.ToolTipIcon]::Info)
        }
    })

    $itemAutostart = New-Object System.Windows.Forms.ToolStripMenuItem (Decode-U '\u5f00\u673a\u9759\u9ed8\u81ea\u542f')
    $itemAutostart.CheckOnClick = $true
    $itemAutostart.Checked = Test-AutostartEnabled
    $itemAutostart.Add_Click({
        Set-AutostartState $itemAutostart.Checked
    })

    $itemRestart = New-Object System.Windows.Forms.ToolStripMenuItem (Decode-U '\u91cd\u542f\u540e\u53f0\u670d\u52a1')
    $itemRestart.Add_Click({
        Stop-BackendProcess
        Start-BackendProcess
        [void](Wait-HealthReady 6000)
        $notifyIcon.ShowBalloonTip(2000, 'woolgathering', (Decode-U '\u540e\u53f0\u670d\u52a1\u5df2\u91cd\u542f'), [System.Windows.Forms.ToolTipIcon]::Info)
    })

    $itemExit = New-Object System.Windows.Forms.ToolStripMenuItem (Decode-U '\u9000\u51fa woolgathering')
    $itemExit.Add_Click({
        $notifyIcon.Visible = $false
        Stop-BackendProcess
        [System.Windows.Forms.Application]::Exit()
    })

    [void]$menu.Items.Add($itemOpen)
    [void]$menu.Items.Add($itemCopy)
    [void]$menu.Items.Add($itemLogs)
    [void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
    [void]$menu.Items.Add($itemAutostart)
    [void]$menu.Items.Add($itemRestart)
    [void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
    [void]$menu.Items.Add($itemExit)

    $notifyIcon.ContextMenuStrip = $menu
    $notifyIcon.Add_DoubleClick({ Open-AppWindow (Get-ActiveUrl) })

    if (-not $Silent) {
        Open-AppWindow $readyUrl
    }

    [System.Windows.Forms.Application]::Run()
} finally {
    if ($null -ne $notifyIcon) {
        $notifyIcon.Visible = $false
        $notifyIcon.Dispose()
    }
    Stop-BackendProcess
    try { $mutex.ReleaseMutex() } catch {}
    $mutex.Dispose()
}
