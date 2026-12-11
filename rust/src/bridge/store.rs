//! JSON store + app paths.
//!
//! Mirrors `desktop/src/bridge/store.js`: one JSON document, atomic writes, a
//! recovery copy when the file is unreadable, and a schema that stays compatible
//! with the Android build's `.json` backups (progress keys are the same SHA-256
//! scheme), so a backup moves between phone and desktop in both directions.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde_json::{Map, Value};

pub const MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;

/// Where Kuro keeps its data on this machine.
///
/// Windows: `%APPDATA%\Kuro TV\`
/// macOS:   `~/Library/Application Support/Kuro TV/`
/// Linux:   `$XDG_CONFIG_HOME/kuro-tv/` (or `~/.config/kuro-tv/`)
pub fn data_dir() -> PathBuf {
    if let Ok(explicit) = std::env::var("KURO_DATA_DIR") {
        return PathBuf::from(explicit);
    }
    #[cfg(windows)]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            return PathBuf::from(appdata).join("Kuro TV");
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home).join("Library/Application Support/Kuro TV");
        }
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
            return PathBuf::from(xdg).join("kuro-tv");
        }
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home).join(".config/kuro-tv");
        }
    }
    PathBuf::from("kuro-tv-data")
}

/// A flat key/value document persisted as one JSON object.
///
/// Cloning shares the same in-memory document (the `Arc`), so the bridge, the
/// news cache and the accounts code all write through one store.
#[derive(Clone)]
pub struct Store {
    path: PathBuf,
    data: Arc<Mutex<Map<String, Value>>>,
}

impl Store {
    /// Opens (or creates) the document. A corrupt file is kept as `*.corrupt-<n>`
    /// and replaced with an empty document rather than failing to start.
    pub fn open(path: impl AsRef<Path>) -> Store {
        let path = path.as_ref().to_path_buf();
        let mut data = Map::new();
        if let Ok(meta) = fs::metadata(&path) {
            if meta.len() <= MAX_FILE_BYTES {
                if let Ok(text) = fs::read_to_string(&path) {
                    match serde_json::from_str::<Value>(&text) {
                        Ok(Value::Object(map)) => data = map,
                        _ => {
                            let backup = path.with_extension("json.corrupt");
                            let _ = fs::copy(&path, backup);
                        }
                    }
                }
            }
        }
        Store {
            path,
            data: Arc::new(Mutex::new(data)),
        }
    }

    pub fn default_store() -> Store {
        let dir = data_dir();
        let _ = fs::create_dir_all(&dir);
        Store::open(dir.join("kuro.json"))
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn get(&self, key: &str) -> Option<Value> {
        self.data.lock().ok()?.get(key).cloned()
    }

    pub fn get_string(&self, key: &str, fallback: &str) -> String {
        match self.get(key) {
            Some(Value::String(value)) => value,
            _ => fallback.to_string(),
        }
    }

    pub fn get_bool(&self, key: &str, fallback: bool) -> bool {
        match self.get(key) {
            Some(Value::Bool(value)) => value,
            _ => fallback,
        }
    }

    pub fn get_number(&self, key: &str, fallback: f64) -> f64 {
        match self.get(key) {
            Some(Value::Number(number)) => number.as_f64().unwrap_or(fallback),
            _ => fallback,
        }
    }

    pub fn get_object(&self, key: &str) -> Map<String, Value> {
        match self.get(key) {
            Some(Value::Object(map)) => map,
            _ => Map::new(),
        }
    }

    pub fn set(&self, key: &str, value: Value) {
        if let Ok(mut data) = self.data.lock() {
            data.insert(key.to_string(), value);
        }
        self.flush();
    }

    pub fn remove(&self, key: &str) {
        if let Ok(mut data) = self.data.lock() {
            data.remove(key);
        }
        self.flush();
    }

    /// Writes the whole document atomically (temp file + rename).
    pub fn flush(&self) {
        let snapshot = match self.data.lock() {
            Ok(data) => Value::Object(data.clone()),
            Err(_) => return,
        };
        let text = serde_json::to_string_pretty(&snapshot).unwrap_or_else(|_| "{}".into());
        let tmp = self.path.with_extension("json.tmp");
        if let Some(parent) = self.path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let written = fs::File::create(&tmp).and_then(|mut file| {
            file.write_all(text.as_bytes())?;
            file.sync_all()
        });
        if written.is_ok() {
            let _ = fs::rename(&tmp, &self.path);
        }
    }

    /// The flat `{ key: ms }` playback document, exactly what the Android build
    /// keeps in `SharedPreferences` (`progress`, `intro-start:…`, `outro-end:…`).
    pub fn playback(&self) -> Map<String, Value> {
        self.get_object("playback")
    }

    /// Exports the keys a local `.json` backup carries (same shape as Android).
    pub fn export_backup(&self) -> Value {
        let data = self.data.lock().map(|d| d.clone()).unwrap_or_default();
        let playback = data.get("playback").cloned().unwrap_or_else(|| Value::Object(Map::new()));
        serde_json::json!({
            "format": "kuro-local-backup",
            "version": 1,
            "exportedAt": now_ms(),
            "playback": playback,
            "settings": data.get("settings").cloned().unwrap_or(Value::Null),
            "theme": {
                "accent": data.get("theme.accent").cloned().unwrap_or(Value::Null),
                "amoled": data.get("theme.amoled").cloned().unwrap_or(Value::Null),
            },
        })
    }
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
