<#
.SYNOPSIS
    Builds Kuro TV Desktop 1.0.0 (the Rust app) and packages it as a portable zip.

.DESCRIPTION
    Does exactly what CI does, on your machine:

      1. extracts the pinned 1.5.8 web bundle from releases/Kuro-tv-1.5.8-Source.zip
         into desktop/assets (SHA-256 checked against desktop/desktop.json)
      2. cargo build --release
      3. assembles "Kuro TV/Kuro TV.exe" + assets + player + README
      4. zips it and writes the .sha256

    Everything lands in rust/dist/. Nothing is uploaded anywhere.

.PARAMETER SkipTests
    Skip `cargo test --no-default-features` (the headless bridge suite).

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\build-desktop.ps1

.NOTES
    Needs: Rust (stable, 1.77+) with the MSVC toolchain, Node.js 20+, and the
    WebView2 runtime (present on Windows 10/11). The Visual Studio Build Tools
    "Desktop development with C++" workload provides the linker.
#>
[CmdletBinding()]
param(
    [switch]$SkipTests
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Push-Location $root
try {
    function Step($text) { Write-Host "`n==> $text" -ForegroundColor Cyan }

    Step 'Checking the toolchain'
    foreach ($tool in @('cargo', 'node')) {
        if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) {
            throw "$tool is not on PATH. Install Rust (https://rustup.rs) and Node.js, then reopen the terminal."
        }
    }
    $version = (Select-String -Path 'rust/Cargo.toml' -Pattern '^version = "(.+)"').Matches.Groups[1].Value
    Write-Host "    desktop version: $version"

    Step 'Extracting the pinned 1.5.8 web bundle'
    Push-Location desktop
    try {
        node scripts/sync-assets.cjs
        if ($LASTEXITCODE -ne 0) { throw 'sync-assets failed (the archive must match desktop/desktop.json).' }
    } finally { Pop-Location }
    if (-not (Test-Path 'desktop/assets/index.html')) { throw 'desktop/assets/index.html is missing.' }
    if (-not (Test-Path 'rust/src/player/player.html')) { throw 'rust/src/player/player.html is missing.' }

    if (-not $SkipTests) {
        Step 'Bridge tests (no window)'
        Push-Location rust
        try {
            cargo test --no-default-features
            if ($LASTEXITCODE -ne 0) { throw 'cargo test failed.' }
        } finally { Pop-Location }
    }

    Step "Building the release exe"
    Push-Location rust
    try {
        cargo build --release
        if ($LASTEXITCODE -ne 0) { throw 'cargo build failed.' }
    } finally { Pop-Location }
    $exe = 'rust/target/release/kuro-tv.exe'
    if (-not (Test-Path $exe)) { throw "expected $exe after the build." }

    Step 'Assembling the portable folder'
    $out = "rust/dist/Kuro TV"
    if (Test-Path 'rust/dist') { Remove-Item 'rust/dist' -Recurse -Force }
    New-Item -ItemType Directory -Force -Path $out | Out-Null
    Copy-Item $exe "$out/Kuro TV.exe"
    Copy-Item 'desktop/assets' "$out/assets" -Recurse
    Copy-Item 'rust/src/player' "$out/player" -Recurse
    if (Test-Path 'rust/README.md') { Copy-Item 'rust/README.md' "$out/README.md" }
    if (Test-Path 'RELEASE-NOTES.md') { Copy-Item 'RELEASE-NOTES.md' "$out/RELEASE-NOTES.md" }

    Step 'Zipping'
    $zip = "rust/dist/Kuro-TV-$version-windows-x64.zip"
    Compress-Archive -Path "$out/*" -DestinationPath $zip -Force
    $hash = (Get-FileHash -Algorithm SHA256 $zip).Hash.ToLower()
    "$hash  $(Split-Path $zip -Leaf)" | Out-File "$zip.sha256" -Encoding ascii

    Write-Host "`nDone." -ForegroundColor Green
    Get-Item $zip | Select-Object FullName, @{n = 'MB'; e = { [math]::Round($_.Length / 1MB, 1) } } | Format-List
    Write-Host "sha256: $hash"
    Write-Host ("Run it with: {0}" -f (Join-Path $root (Join-Path $out 'Kuro TV.exe')))
} finally {
    Pop-Location
}
