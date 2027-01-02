param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('screenshot', 'click', 'cursor', 'info')]
  [string]$Action,
  [string]$OutFile = '',
  [int]$X = 0,
  [int]$Y = 0,
  [ValidateSet('left', 'right')]
  [string]$Button = 'left',
  [int]$Count = 1,
  [ValidateSet('png', 'jpeg')]
  [string]$Format = 'png',
  [int]$Quality = 82,
  [int]$MaxWidth = 0
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

Add-Type @"
using System;
using System.Runtime.InteropServices;

public static class P0Native
{
    [DllImport("user32.dll")]
    public static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    public static extern bool SetProcessDpiAwarenessContext(IntPtr value);

    [DllImport("user32.dll")]
    public static extern bool SetCursorPos(int X, int Y);

    [DllImport("user32.dll")]
    public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT
    {
        public int X;
        public int Y;
    }

    [DllImport("user32.dll")]
    public static extern bool GetCursorPos(out POINT lpPoint);

    public static int[] GetCursor()
    {
        POINT point;
        if (!GetCursorPos(out point)) return new int[] { -1, -1 };
        return new int[] { point.X, point.Y };
    }
}
"@

try {
  [P0Native]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null
} catch {
  try { [P0Native]::SetProcessDPIAware() | Out-Null } catch { }
}

function Get-ScreenInfo {
  $virtual = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $displays = @()
  foreach ($screen in [System.Windows.Forms.Screen]::AllScreens) {
    $bounds = $screen.Bounds
    $displays += [pscustomobject]@{
      device = $screen.DeviceName
      primary = [bool]$screen.Primary
      x = [int]$bounds.X
      y = [int]$bounds.Y
      width = [int]$bounds.Width
      height = [int]$bounds.Height
    }
  }
  return [pscustomobject]@{
    ok = $true
    width = [int]$virtual.Width
    height = [int]$virtual.Height
    origin = [pscustomobject]@{ x = [int]$virtual.Left; y = [int]$virtual.Top }
    displays = $displays
    dpiAware = $true
  }
}

if ($Action -eq 'info') {
  Get-ScreenInfo | ConvertTo-Json -Depth 6 -Compress
  exit 0
}

if ($Action -eq 'cursor') {
  $point = [P0Native]::GetCursor()
  [pscustomobject]@{ ok = $true; screenX = [int]$point[0]; screenY = [int]$point[1] } | ConvertTo-Json -Compress
  exit 0
}

if ($Action -eq 'screenshot') {
  $info = Get-ScreenInfo
  $ext = if ($Format -eq 'jpeg') { '.jpg' } else { '.png' }
  if ([string]::IsNullOrWhiteSpace($OutFile)) {
    $OutFile = Join-Path $env:TEMP ('p0-shot-' + [guid]::NewGuid().ToString('N') + $ext)
  }
  $source = New-Object System.Drawing.Bitmap([int]$info.width, [int]$info.height)
  $graphics = [System.Drawing.Graphics]::FromImage($source)
  try {
    $graphics.CopyFromScreen([int]$info.origin.x, [int]$info.origin.y, 0, 0, $source.Size, [System.Drawing.CopyPixelOperation]::SourceCopy)
  } finally {
    $graphics.Dispose()
  }
  $imgW = [int]$info.width
  $imgH = [int]$info.height
  $scale = 1.0
  if ($MaxWidth -gt 0 -and $info.width -gt $MaxWidth) {
    $imgW = [int]$MaxWidth
    $imgH = [int][Math]::Round([double]$info.height * $imgW / [double]$info.width)
    $scale = [double]$imgW / [double]$info.width
    $scaled = New-Object System.Drawing.Bitmap($imgW, $imgH)
    $scaledGraphics = [System.Drawing.Graphics]::FromImage($scaled)
    try {
      $scaledGraphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $scaledGraphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
      $scaledGraphics.DrawImage($source, 0, 0, $imgW, $imgH)
    } finally {
      $scaledGraphics.Dispose()
      $source.Dispose()
    }
    $bitmap = $scaled
  } else {
    $bitmap = $source
  }
  try {
    if ($Format -eq 'jpeg') {
      $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
      $encoder = [System.Drawing.Imaging.Encoder]::Quality
      $encoderParams = New-Object System.Drawing.Imaging.EncoderParameters(1)
      $encoderParams.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter($encoder, [long]$Quality)
      $bitmap.Save($OutFile, $codec, $encoderParams)
      $encoderParams.Dispose()
    } else {
      $bitmap.Save($OutFile, [System.Drawing.Imaging.ImageFormat]::Png)
    }
  } finally {
    $bitmap.Dispose()
  }
  [pscustomobject]@{
    ok = $true
    file = $OutFile
    width = $imgW
    height = $imgH
    desktopWidth = [int]$info.width
    desktopHeight = [int]$info.height
    scale = $scale
    format = $Format
    origin = $info.origin
    displays = $info.displays
  } | ConvertTo-Json -Depth 6 -Compress
  exit 0
}

if ($Action -eq 'click') {
  if ($Count -lt 1) { $Count = 1 }
  $down = if ($Button -eq 'right') { 0x0008 } else { 0x0002 }
  $up = if ($Button -eq 'right') { 0x0010 } else { 0x0004 }
  if (-not [P0Native]::SetCursorPos($X, $Y)) {
    [pscustomobject]@{ ok = $false; error = 'SetCursorPos failed' } | ConvertTo-Json -Compress
    exit 1
  }
  # Give the renderer time to process the forwarded mousemove and toggle
  # Electron's ignore-mouse mode before the button event is injected.
  Start-Sleep -Milliseconds 150
  for ($i = 0; $i -lt $Count; $i++) {
    [P0Native]::mouse_event([uint32]$down, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 30
    [P0Native]::mouse_event([uint32]$up, 0, 0, 0, [UIntPtr]::Zero)
    if ($i -lt ($Count - 1)) { Start-Sleep -Milliseconds 80 }
  }
  Start-Sleep -Milliseconds 60
  $point = [P0Native]::GetCursor()
  [pscustomobject]@{
    ok = $true
    screenX = [int]$X
    screenY = [int]$Y
    cursorX = [int]$point[0]
    cursorY = [int]$point[1]
    button = $Button
    count = $Count
  } | ConvertTo-Json -Compress
  exit 0
}
