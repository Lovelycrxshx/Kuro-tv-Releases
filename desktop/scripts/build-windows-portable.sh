#!/usr/bin/env bash
#
# Builds a runnable Windows app for Kuro TV on a Linux machine, with no Windows
# toolchain, no wine and no cross-compiler.
#
# How: Electron ships a complete Windows runtime as a ZIP (electron.exe + its DLLs).
# This script downloads that runtime, renames electron.exe to "Kuro TV.exe", drops
# the app into resources/app, prunes it, and zips the folder. Unzip the result on
# Windows and double-click. If `makensis` is available it also builds a one-file
# installer.
#
#   ./scripts/build-windows-portable.sh                  # 64-bit, latest pinned version
#   ./scripts/build-windows-portable.sh --arch ia32      # 32-bit Windows
#   ./scripts/build-windows-portable.sh --electron-zip /path/electron-v33.2.0-win32-x64.zip
#   KURO_ELECTRON_VERSION=33.2.0 ./scripts/build-windows-portable.sh
#   ./scripts/build-windows-portable.sh --installer      # also build Setup.exe (needs nsis)
#
# Needs: curl, unzip, zip (or python3 as a fallback), ~700 MB of disk.
# Requires internet for the Electron download (about 110 MB, once).

set -euo pipefail

ARCH="x64"
VERSION="${KURO_ELECTRON_VERSION:-33.2.0}"
ELECTRON_ZIP=""
MAKE_INSTALLER="no"

while [ $# -gt 0 ]; do
  case "$1" in
    --arch) ARCH="${2:?--arch needs x64 or ia32}"; shift 2 ;;
    --version) VERSION="$2"; shift 2 ;;
    --electron-zip) ELECTRON_ZIP="$2"; shift 2 ;;
    --installer) MAKE_INSTALLER="yes"; shift ;;
    -h|--help) sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP="$(cd "$HERE/.." && pwd)"          # desktop/
NAME="Kuro TV"
OUT="$APP/release/windows-portable"
PAYLOAD="$OUT/$NAME"
ZIP_OUT="$APP/release/Kuro-TV-$(node -p "require('$APP/package.json').version" 2>/dev/null || echo 1.5.8)-win${ARCH}-portable.zip"

say() { printf '\033[1m[kuro]\033[0m %s\n' "$*"; }
die() { printf '\033[31m[kuro] %s\033[0m\n' "$*" >&2; exit 1; }

for tool in curl unzip; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool is required (apt-get install -y $tool)"
done

# ----------------------------------------------------------------- app files
say "app folder: $APP"

if [ ! -f "$APP/assets/index.html" ]; then
  say "extracting the web bundle from the release source archive..."
  if command -v node >/dev/null 2>&1; then
    ( cd "$APP" && node scripts/sync-assets.cjs --quiet ) || die "sync-assets failed"
  else
    SRC_ZIP="$(ls -1 "$APP"/../releases/Kuro-tv-*-Source.zip 2>/dev/null | sort -V | tail -n 1 || true)"
    [ -n "$SRC_ZIP" ] || die "assets/ is missing and no releases/Kuro-tv-*-Source.zip was found"
    TMP="$(mktemp -d)"
    unzip -q "$SRC_ZIP" 'assets/*' -d "$TMP"
    cp -r "$TMP/assets" "$APP/assets"
    rm -rf "$TMP"
  fi
fi
[ -f "$APP/assets/index.html" ] || die "assets/index.html is still missing"
[ -f "$APP/src/main.js" ] || die "src/main.js is missing — run this from the desktop/ folder of the project"

# ------------------------------------------------------------ electron runtime
mkdir -p "$OUT"
if [ -z "$ELECTRON_ZIP" ]; then
  ELECTRON_ZIP="$OUT/electron-v$VERSION-win32-$ARCH.zip"
  if [ ! -s "$ELECTRON_ZIP" ]; then
    URL="https://github.com/electron/electron/releases/download/v$VERSION/electron-v$VERSION-win32-$ARCH.zip"
    say "downloading the Windows runtime ($VERSION, $ARCH, ~110 MB)..."
    curl -fL --retry 3 --retry-delay 2 -o "$ELECTRON_ZIP.part" "$URL" || die "download failed: $URL"
    mv "$ELECTRON_ZIP.part" "$ELECTRON_ZIP"
    # Verify against Electron's published checksums when they can be fetched.
    if curl -fsL --max-time 60 -o "$OUT/SHASUMS256.txt" \
        "https://github.com/electron/electron/releases/download/v$VERSION/SHASUMS256.txt"; then
      EXPECTED="$(grep -E " electron-v$VERSION-win32-$ARCH\.zip$" "$OUT/SHASUMS256.txt" | awk '{print $1}' | head -n 1)"
      if [ -n "$EXPECTED" ]; then
        ACTUAL="$(sha256sum "$ELECTRON_ZIP" | awk '{print $1}')"
        [ "$EXPECTED" = "$ACTUAL" ] || die "checksum mismatch for the Electron runtime"
        say "checksum ok"
      fi
    fi
  fi
fi
[ -s "$ELECTRON_ZIP" ] || die "no Electron runtime zip at $ELECTRON_ZIP"

# ------------------------------------------------------------------- assemble
say "unpacking the runtime..."
rm -rf "$PAYLOAD"
mkdir -p "$PAYLOAD"
unzip -q "$ELECTRON_ZIP" -d "$PAYLOAD"

[ -f "$PAYLOAD/electron.exe" ] || die "electron.exe is missing from the runtime zip"

say "installing the app into resources/app..."
mkdir -p "$PAYLOAD/resources/app"
rm -f "$PAYLOAD/resources/default_app.asar"
cp -r "$APP/src" "$PAYLOAD/resources/app/src"
cp -r "$APP/assets" "$PAYLOAD/resources/app/assets"
cp "$APP/package.json" "$PAYLOAD/resources/app/package.json"
mkdir -p "$PAYLOAD/resources/app/build"
cp "$APP/build/icon.png" "$PAYLOAD/resources/app/build/icon.png" 2>/dev/null || true

# Trim what a shipped app does not need; the runtime itself stays untouched.
rm -rf "$PAYLOAD/resources/inspector" 2>/dev/null || true
if [ -d "$PAYLOAD/locales" ]; then
  find "$PAYLOAD/locales" -type f ! -name 'en-US.pak' -delete
fi

mv "$PAYLOAD/electron.exe" "$PAYLOAD/$NAME.exe"

# Embed the exe name + icon so Task Manager and Explorer show "Kuro TV".
# (Needs wine/rcedit; skipped when unavailable — the app still runs.)
say "payload ready: $(du -sh "$PAYLOAD" | awk '{print $1}')"

# ----------------------------------------------------------------------- zip
say "packing $ZIP_OUT ..."
rm -f "$ZIP_OUT"
if command -v zip >/dev/null 2>&1; then
  ( cd "$OUT" && zip -q -9 -r "$ZIP_OUT" "$NAME" -x "*.pdb" )
else
  python3 - "$OUT" "$NAME" "$ZIP_OUT" <<'PY'
import os, sys, zipfile
root, name, out = sys.argv[1], sys.argv[2], sys.argv[3]
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
    base = os.path.join(root, name)
    for folder, _dirs, files in os.walk(base):
        for f in files:
            full = os.path.join(folder, f)
            zf.write(full, os.path.relpath(full, root))
PY
fi
say "portable app: $ZIP_OUT ($(du -h "$ZIP_OUT" | awk '{print $1}'))"

# ----------------------------------------------------------------- installer
if [ "$MAKE_INSTALLER" = "yes" ]; then
  if ! command -v makensis >/dev/null 2>&1; then
    say "makensis not found — skipping the installer (apt-get install -y nsis)"
  else
    APP_VERSION="$(node -p "require('$APP/package.json').version" 2>/dev/null || echo 1.5.8)"
    NSI="$OUT/kuro.nsi"
    cat > "$NSI" <<NSIS
Unicode true
Name "$NAME"
OutFile "$OUT/Kuro-TV-$APP_VERSION-win${ARCH}-setup.exe"
InstallDir "\$LOCALAPPDATA\\\\$NAME"
RequestExecutionLevel user
SetCompressor /SOLID lzma
Page directory
Page instfiles
Section "Install"
  SetOutPath "\$INSTDIR"
  File /r "$PAYLOAD\\*.*"
  CreateShortcut "\$DESKTOP\\\\$NAME.lnk" "\$INSTDIR\\\\$NAME.exe"
  CreateDirectory "\$SMPROGRAMS\\\\$NAME"
  CreateShortcut "\$SMPROGRAMS\\\\$NAME\\\\$NAME.lnk" "\$INSTDIR\\\\$NAME.exe"
  WriteUninstaller "\$INSTDIR\\\\Uninstall $NAME.exe"
SectionEnd
Section "Uninstall"
  Delete "\$DESKTOP\\\\$NAME.lnk"
  RMDir /r "\$SMPROGRAMS\\\\$NAME"
  RMDir /r "\$INSTDIR"
SectionEnd
NSIS
    ( cd "$OUT" && makensis -V2 "$NSI" ) || say "makensis failed — the portable zip is still usable"
    ls -1 "$OUT"/*setup.exe 2>/dev/null || true
  fi
fi

cat <<DONE

Done.

  app folder : $PAYLOAD
  download   : $ZIP_OUT

On Windows: unzip, then run "$NAME.exe" from inside the "$NAME" folder. Keep the
folder together — the .exe needs the DLLs that ship beside it.

Unsigned build: SmartScreen shows "Windows protected your PC" on first launch
("More info" -> "Run anyway"). Signing needs your own certificate (CSC_LINK).

Getting the file off this machine, pick one:
  scp -P <port> <user>@<host>:"$ZIP_OUT" .
  python3 -m http.server 8080 --directory "$APP/release"     # then open port 8080
DONE
