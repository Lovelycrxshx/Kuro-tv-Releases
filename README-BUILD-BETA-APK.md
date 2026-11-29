# Build the Kuro 1.5.6 beta APK (GitHub Actions → Drive)

The sandbox cannot compile the APK (no JDK/javac, no Android SDK/NDK/Gradle,
and those toolchains are hosted on hosts the sandbox cannot reach). A GitHub
Actions `ubuntu-latest` runner has the full toolchain, so `build-beta-apk.yml`
builds and signs the beta APK there and uploads it to your Google Drive.

## What the workflow does
1. Installs JDK 17, Android SDK (platform 35, build-tools 35.0.1, NDK r27c).
2. Downloads the **patched beta source** (`Kuro-tv-1.5.6-beta-Source.zip`) and
   the **Discord AAR** from Drive (public links).
3. Downloads the **signing key + password** from Drive (via rclone, not public).
4. Runs the project's `build.sh` (JNI bridge → AI asset → `gradlew assembleRelease`
   → zipalign → apksigner sign → verify).
5. Computes the APK SHA-256.
6. Uploads the signed `Kuro-tv-1.5.6-beta.apk` + `.sha256` to the **Kuro** Drive
   folder via rclone.

## One-time setup — add the Drive service account secret
1. Create a Google Cloud service account and enable the **Google Drive API**.
2. Create/download a JSON key for it.
3. Share the **Kuro** Drive folder
   (`1_lRTGIyahN-fABGstO6t4srd6TkJ0DOb`) with the service-account email,
   role **writer**. (This lets the runner read the signing key/password and
   write the built APK.)
4. Add the JSON key to the repo as a secret named **`DRIVE_SERVICE_ACCOUNT`**:
   ```
   gh secret set DRIVE_SERVICE_ACCOUNT --repo Lovelycrxshx/Kuro-tv-Releases --file sa.json
   ```
   (or via GitHub → Settings → Secrets and variables → Actions → New repository secret).

## Run it
- **Manual:** Actions tab → "build Kuro beta APK" → Run workflow.
- **Automatic:** any push that touches `.github/workflows/build-beta-apk.yml`.

The run summary shows the APK name and SHA-256. The APK + `.sha256` land in the
Drive **Kuro** folder.

## Notes
- The signing key never becomes public — it is fetched from Drive through the
  service account, not via a public link.
- The patched source and Discord AAR are public on Drive so the runner can fetch
  them without credentials.
