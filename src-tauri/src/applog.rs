//! Plain-text log file so testers can send us what happened. Release builds on
//! Windows have no console, so stderr alone is invisible there.
//!
//! Never call this from a realtime audio callback: it takes a lock and writes
//! to a file.

use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use parking_lot::Mutex;

/// The log is moved to `vail-zoomer.old.log` once it grows past this.
const MAX_LOG_BYTES: u64 = 1_000_000;

struct LogFile {
    path: PathBuf,
    file: File,
    written: u64,
    max_bytes: u64,
}

impl LogFile {
    fn open(path: PathBuf, max_bytes: u64) -> std::io::Result<Self> {
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir)?;
        }
        let file = OpenOptions::new().create(true).append(true).open(&path)?;
        let written = file.metadata()?.len();
        Ok(Self { path, file, written, max_bytes })
    }

    fn write_line(&mut self, line: &str) {
        if self.written >= self.max_bytes {
            let _ = fs::copy(&self.path, self.path.with_extension("old.log"));
            // An append-only handle may not truncate on Windows, so do it
            // through a second one; ours then appends from the new end.
            if File::create(&self.path).is_ok() {
                self.written = 0;
            }
        }
        if self.file.write_all(line.as_bytes()).is_ok() {
            self.written += line.len() as u64;
        }
    }
}

static LOG: Mutex<Option<LogFile>> = Mutex::new(None);

pub fn log_path() -> Option<PathBuf> {
    dirs::config_dir().map(|d| d.join("vail-zoomer").join("vail-zoomer.log"))
}

/// Open the log file and record panics in it. The app works without a log.
pub fn init() {
    let Some(path) = log_path() else { return };
    match LogFile::open(path, MAX_LOG_BYTES) {
        Ok(f) => *LOG.lock() = Some(f),
        Err(e) => eprintln!("[log] Could not open log file: {}", e),
    }
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        write(format_args!("[panic] {}", info));
        default_hook(info);
    }));
}

pub fn write(args: std::fmt::Arguments) {
    let home = dirs::home_dir();
    let msg = redact_home(&args.to_string(), home.as_deref());
    eprintln!("{}", msg);
    let line = format!("{} {}\n", timestamp(SystemTime::now()), msg);
    if let Some(log) = LOG.lock().as_mut() {
        log.write_line(&line);
    }
}

/// People post these logs publicly, so keep the account name out of paths.
fn redact_home(msg: &str, home: Option<&Path>) -> String {
    let Some(home) = home.map(|h| h.to_string_lossy().into_owned()).filter(|h| h.len() > 1) else {
        return msg.to_string();
    };
    // `{:?}` on a Windows path doubles the backslashes.
    msg.replace(&home.replace('\\', "\\\\"), "~").replace(&home, "~")
}

/// `2026-01-31 23:59:59.123Z`
fn timestamp(t: SystemTime) -> String {
    let d = t.duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = d.as_secs();
    let (y, m, day) = civil_from_days((secs / 86_400) as i64);
    let s = secs % 86_400;
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}.{:03}Z",
        y, m, day, s / 3600, s / 60 % 60, s % 60, d.subsec_millis()
    )
}

/// Days since 1970-01-01 to a calendar date (Howard Hinnant's algorithm).
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

/// `eprintln!` that also lands in the log file.
#[macro_export]
macro_rules! logln {
    ($($arg:tt)*) => { $crate::applog::write(format_args!($($arg)*)) };
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn timestamps_are_calendar_correct() {
        let at = |s| timestamp(UNIX_EPOCH + Duration::from_millis(s));
        assert_eq!(at(0), "1970-01-01 00:00:00.000Z");
        assert_eq!(at(951_782_400_000), "2000-02-29 00:00:00.000Z");
        assert_eq!(at(1_798_761_599_123), "2026-12-31 23:59:59.123Z");
    }

    #[test]
    fn home_is_redacted_plain_and_debug_escaped() {
        let home = Path::new(r"C:\Users\ray");
        assert_eq!(redact_home(r"at C:\Users\ray\x", Some(home)), r"at ~\x");
        assert_eq!(redact_home(r#""C:\\Users\\ray\\x""#, Some(home)), r#""~\\x""#);
    }

    #[test]
    fn log_rotates_and_keeps_writing() {
        let dir = std::env::temp_dir().join(format!("vz-log-test-{}", std::process::id()));
        let path = dir.join("a.log");
        let mut log = LogFile::open(path.clone(), 10).unwrap();
        log.write_line("0123456789\n");
        log.write_line("second\n");
        log.write_line("x\n");
        assert_eq!(fs::read_to_string(&path).unwrap(), "second\nx\n");
        assert_eq!(fs::read_to_string(path.with_extension("old.log")).unwrap(), "0123456789\n");
        drop(log);
        fs::remove_dir_all(&dir).unwrap();
    }
}
