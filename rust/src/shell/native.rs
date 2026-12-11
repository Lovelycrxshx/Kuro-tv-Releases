//! The few places the desktop app needs an OS dialog.
//!
//! Android reaches these through `ACTION_OPEN_DOCUMENT` / `ACTION_CREATE_DOCUMENT`
//! and `MainActivity`'s image pipeline; Electron used `dialog.showSaveDialog` and
//! `dialog.showOpenDialog`. This is the same set of interactions, using the native
//! Win32 dialogs, with the Android image rules kept exactly: a centre crop to
//! 320×320 (avatar) or 1000×400 (banner), JPEG quality 82, and a hard 600 KB cap
//! on the resulting data URL.

use std::path::PathBuf;

const MAX_BACKUP_BYTES: u64 = 6_000_000;
const MAX_IMAGE_BYTES: u64 = 2_500_000;
const MAX_DATA_URL: usize = 600_000;

/// Saves a backup the page built. Returns the path it landed on.
pub fn save_backup(text: &str) -> Result<PathBuf, String> {
    if text.is_empty() || text.len() as u64 > MAX_BACKUP_BYTES {
        return Err("That backup is too large to save.".into());
    }
    let target = rfd::FileDialog::new()
        .set_title("Save Kuro backup")
        .set_file_name("kuro-local-backup.json")
        .add_filter("JSON backup", &["json"])
        .save_file()
        .ok_or_else(|| "No file was chosen.".to_string())?;
    std::fs::write(&target, text).map_err(|_| "Could not write the backup.".to_string())?;
    Ok(target)
}

/// Reads a backup the user picked; the page validates and merges it.
pub fn open_backup() -> Result<String, String> {
    let source = rfd::FileDialog::new()
        .set_title("Open a Kuro backup")
        .add_filter("JSON backup", &["json"])
        .pick_file()
        .ok_or_else(|| "No file was chosen.".to_string())?;
    let meta = std::fs::metadata(&source).map_err(|_| "Could not read this backup.".to_string())?;
    if meta.len() > MAX_BACKUP_BYTES {
        return Err("That backup is too large.".into());
    }
    std::fs::read_to_string(&source).map_err(|_| "Could not read this backup.".to_string())
}

/// Avatar/banner picker: centre-crops and re-encodes, then returns a data URL.
pub fn pick_image(kind: &str) -> Result<String, String> {
    let (width, height) = match kind {
        "avatar" => (320u32, 320u32),
        "banner" => (1000u32, 400u32),
        _ => return Err("Unknown image kind.".into()),
    };
    let source = rfd::FileDialog::new()
        .set_title(if kind == "avatar" {
            "Choose a profile picture"
        } else {
            "Choose a banner"
        })
        .add_filter("Images", &["jpg", "jpeg", "png", "webp"])
        .pick_file()
        .ok_or_else(|| "No image was chosen.".to_string())?;
    let meta = std::fs::metadata(&source).map_err(|_| "Could not read that image.".to_string())?;
    if meta.len() > MAX_IMAGE_BYTES {
        return Err("That image is too large. Choose one under 2.5 MB.".into());
    }
    let bytes = std::fs::read(&source).map_err(|_| "Could not read that image.".to_string())?;
    crop(&bytes, width, height)
}

/// Centre-crops to the target box and encodes a JPEG, mirroring `MainActivity`.
pub fn crop(bytes: &[u8], width: u32, height: u32) -> Result<String, String> {
    use image::imageops::FilterType;
    use image::ImageReader;
    use std::io::Cursor;

    let reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|_| "That file is not an image.".to_string())?;
    let image = reader
        .decode()
        .map_err(|_| "Could not read that image.".to_string())?;
    if image.width() > 32_768 || image.height() > 32_768 {
        return Err("That image is too large to use.".into());
    }
    let cropped = image.resize_to_fill(width, height, FilterType::Lanczos3);
    let mut out = Cursor::new(Vec::new());
    let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 82);
    cropped
        .write_with_encoder(&mut encoder)
        .map_err(|_| "Could not prepare that image.".to_string())?;
    let encoded = out.into_inner();
    if encoded.len() > MAX_DATA_URL * 3 / 4 {
        return Err("That image is too detailed to use. Try a simpler picture.".into());
    }
    use base64::Engine;
    let data = base64::engine::general_purpose::STANDARD.encode(&encoded);
    let url = format!("data:image/jpeg;base64,{data}");
    if url.len() > MAX_DATA_URL {
        return Err("That image is too large to use.".into());
    }
    Ok(url)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(width: u32, height: u32) -> Vec<u8> {
        let image = image::RgbImage::from_fn(width, height, |x, y| {
            image::Rgb([(x % 255) as u8, (y % 255) as u8, 128])
        });
        let mut out = std::io::Cursor::new(Vec::new());
        image::DynamicImage::ImageRgb8(image)
            .write_to(&mut out, image::ImageFormat::Png)
            .unwrap();
        out.into_inner()
    }

    #[test]
    fn avatar_is_cropped_to_a_square_jpeg_data_url() {
        let url = crop(&sample(900, 500), 320, 320).expect("avatar");
        assert!(url.starts_with("data:image/jpeg;base64,"));
        assert!(url.len() <= MAX_DATA_URL);
    }

    #[test]
    fn banner_is_wider_than_it_is_tall() {
        let bytes = crop(&sample(400, 400), 1000, 400).expect("banner");
        use base64::Engine;
        let raw = bytes
            .trim_start_matches("data:image/jpeg;base64,")
            .to_string();
        let decoded = base64::engine::general_purpose::STANDARD.decode(raw).unwrap();
        let image = image::load_from_memory(&decoded).unwrap();
        assert_eq!((image.width(), image.height()), (1000, 400));
    }

    #[test]
    fn non_images_are_refused() {
        assert!(crop(b"not an image", 320, 320).is_err());
    }
}
