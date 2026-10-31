$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$research = Join-Path $root ".research"
$clickPath = Join-Path $research "m5w-waveform-clipboard-click-result.json"
$readbackPath = Join-Path $research "m5w-waveform-clipboard-readback.json"
$imagePath = Join-Path $research "m5w-waveform-clipboard.png"

if (-not (Test-Path -LiteralPath $clickPath)) {
  throw "Run test:waveform-hold and click Copy in the focused Webview first."
}

$click = Get-Content -Raw -LiteralPath $clickPath | ConvertFrom-Json
if (
  $click.passed -ne $true -or
  $click.clipboard.ok -ne $true -or
  $click.clipboard.trustedClick -ne $true -or
  $click.clipboard.userActivation -ne $true
) {
  throw "The Webview did not report a successful trusted copy. See $clickPath."
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$image = [System.Windows.Forms.Clipboard]::GetImage()
if ($null -eq $image) {
  throw "The local clipboard does not contain an image."
}

try {
  $image.Save($imagePath, [System.Drawing.Imaging.ImageFormat]::Png)
  $bytes = [System.IO.File]::ReadAllBytes($imagePath)
  $signature = [byte[]](137, 80, 78, 71, 13, 10, 26, 10)
  $signatureMatches = $true
  for ($index = 0; $index -lt $signature.Length; $index += 1) {
    if ($bytes[$index] -ne $signature[$index]) {
      $signatureMatches = $false
      break
    }
  }
  $dimensionsMatch =
    $image.Width -eq [int]$click.clipboard.width -and
    $image.Height -eq [int]$click.clipboard.height
  $result = [pscustomobject]@{
    passed = $signatureMatches -and $dimensionsMatch
    clientRoute = "navigator.clipboard.write(ClipboardItem(image/png))"
    hostOsClipboardHelperUsed = $false
    webviewClipboardResult = $click.clipboard
    clipboardReadback = [pscustomobject]@{
      api = "System.Windows.Forms.Clipboard.GetImage()"
      width = $image.Width
      height = $image.Height
      bytes = $bytes.Length
      pngSignature = $signatureMatches
      dimensionsMatch = $dimensionsMatch
      artifact = ".research/m5w-waveform-clipboard.png"
    }
  }
  $result | ConvertTo-Json -Depth 6 | Set-Content -Encoding utf8 -LiteralPath $readbackPath
  if (-not $result.passed) {
    throw "Clipboard image validation failed. See $readbackPath."
  }
  $result | ConvertTo-Json -Depth 6
} finally {
  $image.Dispose()
}
