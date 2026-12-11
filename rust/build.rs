//! Stamps the Windows executable with Kuro's icon and `VERSIONINFO`.
//!
//! The Electron build did this with `scripts/pe-resource.cjs` (its own PE writer,
//! because no Windows toolchain was available). A Rust build links the resource
//! into the exe with `embed-resource`, which runs the real `rc.exe`/`windres` the
//! MSVC toolchain already provides — so the icon, product name and desktop version
//! show up in Explorer, the taskbar and the file's property sheet.
//!
//! Everywhere else this script does nothing.

use std::path::{Path, PathBuf};

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=icon.ico");

    if std::env::var_os("CARGO_FEATURE_DESKTOP").is_none() {
        return;
    }
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }

    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap_or_else(|_| ".".into()));
    let icon = manifest_dir.join("icon.ico");
    if !icon.is_file() {
        println!("cargo:warning=kuro: icon.ico is missing, the exe will have no icon");
        return;
    }

    let Some(rc) = write_resource_script(&manifest_dir, &icon) else {
        println!("cargo:warning=kuro: could not write the resource script");
        return;
    };
    let _ = embed_resource::compile(&rc, embed_resource::NONE);
    let _ = std::fs::remove_file(&rc);
}

/// Writes the `.rc` next to the build output so the icon path can stay absolute
/// and the checked-in tree stays clean.
fn write_resource_script(manifest_dir: &Path, icon: &Path) -> Option<PathBuf> {
    let out_dir = PathBuf::from(std::env::var("OUT_DIR").ok()?);
    let rc = out_dir.join("kuro.rc");
    let icon_path = icon.display().to_string().replace('\\', "\\\\");
    let script = format!(
        "#include <winver.h>\n\
1 ICON \"{icon_path}\"\n\
1 VERSIONINFO\n\
FILEVERSION 1,5,8,0\n\
PRODUCTVERSION 1,5,8,0\n\
FILEOS VOS_NT_WINDOWS32\n\
FILETYPE VFT_APP\n\
BEGIN\n\
  BLOCK \"StringFileInfo\"\n\
  BEGIN\n\
    BLOCK \"040904B0\"\n\
    BEGIN\n\
      VALUE \"CompanyName\", \"Kuro\\0\"\n\
      VALUE \"FileDescription\", \"Kuro TV\\0\"\n\
      VALUE \"FileVersion\", \"1.0.0\\0\"\n\
      VALUE \"InternalName\", \"kuro-tv\\0\"\n\
      VALUE \"LegalCopyright\", \"GPL-3.0 · Kuro\\0\"\n\
      VALUE \"OriginalFilename\", \"Kuro TV.exe\\0\"\n\
      VALUE \"ProductName\", \"Kuro TV\\0\"\n\
      VALUE \"ProductVersion\", \"1.0.0\\0\"\n\
    END\n\
  END\n\
  BLOCK \"VarFileInfo\"\n\
  BEGIN\n\
    VALUE \"Translation\", 0x0409, 1200\n\
  END\n\
END\n"
    );
    let _ = manifest_dir;
    std::fs::write(&rc, script).ok()?;
    Some(rc)
}
