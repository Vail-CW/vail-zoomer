//! Opening an audio device can hang for minutes inside a broken driver. Each
//! stream therefore lives on its own thread: the control thread waits only as
//! long as it wants to, and a stuck device can't take the others down with it.

use crossbeam_channel::{bounded, select, Receiver, RecvTimeoutError, Sender, TryRecvError};
use std::collections::HashMap;
use std::thread;
use std::time::{Duration, Instant};

use crate::logln;

/// How long a device may take before it is reported as stuck. Elsewhere than
/// Windows, opening the mic can include waiting for a permission prompt.
#[cfg(windows)]
pub const OPEN_TIMEOUT: Duration = Duration::from_secs(10);
#[cfg(not(windows))]
pub const OPEN_TIMEOUT: Duration = Duration::from_secs(120);

/// Wait for a device that is already known to be stuck, or for a close.
const SHORT_TIMEOUT: Duration = Duration::from_secs(2);

/// Something that is opened silent and then started (a cpal stream).
pub trait Playable {
    fn begin(&self) -> Result<(), String>;
}

impl Playable for cpal::Stream {
    fn begin(&self) -> Result<(), String> {
        cpal::traits::StreamTrait::play(self).map_err(|e| e.to_string())
    }
}

/// Threads that may still be inside a driver call, by device.
#[derive(Default)]
pub struct Busy(HashMap<String, Vec<Receiver<()>>>);

impl Busy {
    fn waiting_on(&mut self, device: &str) -> Vec<Receiver<()>> {
        self.0.retain(|_, v| {
            v.retain(|done| done.try_recv() != Err(TryRecvError::Disconnected));
            !v.is_empty()
        });
        self.0.get(device).cloned().unwrap_or_default()
    }

    fn add(&mut self, device: &str, done: Receiver<()>) {
        self.0.entry(device.to_string()).or_default().push(done);
    }
}

pub fn stuck_message(device: &str) -> String {
    format!(
        "{} is not responding. Choose a different device, or restart your computer if it keeps happening.",
        device
    )
}

/// A stream owned by its own thread. Close it with `close`; dropping it also
/// closes the stream, without waiting.
pub struct Slot {
    device: String,
    opened: Receiver<Result<(), String>>,
    close: Sender<()>,
    done: Receiver<()>,
    started: Instant,
    timeout: Duration,
}

impl Slot {
    /// Start opening `device`. If an earlier thread is still stuck on it, wait
    /// for that one first instead of piling more calls onto the driver.
    pub fn open<S, F>(busy: &mut Busy, device: String, open: F) -> Self
    where
        S: Playable,
        F: FnOnce() -> Result<S, String> + Send + 'static,
    {
        let earlier = busy.waiting_on(&device);
        let timeout = if earlier.is_empty() { OPEN_TIMEOUT } else { SHORT_TIMEOUT };
        let (opened_tx, opened) = bounded(1);
        let (close, close_rx) = bounded::<()>(0);
        let (done_tx, done) = bounded::<()>(0);
        let name = device.clone();
        thread::spawn(move || {
            // Dropped when this thread ends, which is what `done` signals.
            let _done = done_tx;
            for e in earlier {
                select! {
                    recv(e) -> _ => {}
                    recv(close_rx) -> _ => return,
                }
            }
            let started = Instant::now();
            let stream = match open() {
                Ok(s) => s,
                Err(e) => {
                    let _ = opened_tx.send(Err(e));
                    return;
                }
            };
            if close_rx.try_recv() == Err(TryRecvError::Disconnected) {
                logln!("[audio] {} opened after {} ms, but is no longer wanted", name, started.elapsed().as_millis());
                return;
            }
            let result = stream.begin();
            let ok = result.is_ok();
            if opened_tx.send(result).is_ok() && ok {
                let _ = close_rx.recv();
            }
        });
        Self { device, opened, close, done, started: Instant::now(), timeout }
    }

    pub fn device(&self) -> &str {
        &self.device
    }

    pub fn elapsed(&self) -> Duration {
        self.started.elapsed()
    }

    pub fn overdue(&self) -> bool {
        self.elapsed() >= self.timeout
    }

    /// The result of opening, once there is one. Reported only once.
    pub fn poll(&self) -> Option<Result<(), String>> {
        match self.opened.try_recv() {
            Ok(r) => Some(r),
            Err(TryRecvError::Empty) => None,
            Err(TryRecvError::Disconnected) => Some(Err("the audio thread stopped unexpectedly".to_string())),
        }
    }

    /// Wait for the stream to open, giving up on it after the time limit.
    pub fn wait(self, busy: &mut Busy) -> Result<Self, String> {
        match self.opened.recv_timeout(self.timeout) {
            Ok(Ok(())) => Ok(self),
            Ok(Err(e)) => Err(e),
            Err(RecvTimeoutError::Disconnected) => Err("the audio thread stopped unexpectedly".to_string()),
            Err(RecvTimeoutError::Timeout) => {
                logln!("[audio] {} did not open within {} ms (STUCK)", self.device, self.timeout.as_millis());
                busy.add(&self.device, self.done.clone());
                Err(stuck_message(&self.device))
            }
        }
    }

    /// Close the stream. Waits briefly so its callbacks are gone before a
    /// replacement starts, but never longer than a stuck driver deserves.
    pub fn close(self, busy: &mut Busy) {
        let Slot { device, close, done, .. } = self;
        drop(close);
        if done.recv_timeout(SHORT_TIMEOUT) == Err(RecvTimeoutError::Timeout) {
            logln!("[audio] {} did not close within {} ms (STUCK)", device, SHORT_TIMEOUT.as_millis());
            busy.add(&device, done);
        }
    }
}

/// Run a driver query with the same protection. None if it got stuck.
pub fn query<T: Send + 'static>(busy: &mut Busy, device: &str, f: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    if !busy.waiting_on(device).is_empty() {
        return None;
    }
    let (tx, rx) = bounded(1);
    let (done_tx, done) = bounded::<()>(0);
    thread::spawn(move || {
        let _done = done_tx;
        let _ = tx.send(f());
    });
    match rx.recv_timeout(OPEN_TIMEOUT) {
        Ok(v) => Some(v),
        Err(_) => {
            logln!("[audio] {} did not answer (STUCK)", device);
            busy.add(device, done);
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
    use std::sync::Arc;

    /// Counts how many fake streams are playing.
    struct Fake(Arc<AtomicUsize>, Cell<bool>);
    impl Playable for Fake {
        fn begin(&self) -> Result<(), String> {
            self.1.set(true);
            self.0.fetch_add(1, SeqCst);
            Ok(())
        }
    }
    impl Drop for Fake {
        fn drop(&mut self) {
            if self.1.get() {
                self.0.fetch_sub(1, SeqCst);
            }
        }
    }

    #[test]
    fn opens_plays_and_closes() {
        let mut busy = Busy::default();
        let playing = Arc::new(AtomicUsize::new(0));
        let p = playing.clone();
        let slot = Slot::open(&mut busy, "mic".into(), move || Ok(Fake(p, Cell::new(false)))).wait(&mut busy).unwrap();
        assert_eq!(playing.load(SeqCst), 1);
        slot.close(&mut busy);
        assert_eq!(playing.load(SeqCst), 0);
        assert!(busy.waiting_on("mic").is_empty());
    }

    #[test]
    fn open_error_is_returned() {
        let mut busy = Busy::default();
        let r = Slot::open(&mut busy, "mic".into(), || Err::<Fake, _>("nope".to_string())).wait(&mut busy);
        assert_eq!(r.err().as_deref(), Some("nope"));
    }

    #[test]
    fn stuck_device_does_not_block_others_and_never_plays_late() {
        let mut busy = Busy::default();
        let playing = Arc::new(AtomicUsize::new(0));
        let (release, gate) = bounded::<()>(0);
        let p = playing.clone();
        let stuck = Slot::open(&mut busy, "bad".into(), move || {
            let _ = gate.recv();
            Ok(Fake(p, Cell::new(false)))
        });
        assert!(stuck.poll().is_none());
        let t = Instant::now();
        stuck.close(&mut busy);
        assert!(t.elapsed() < SHORT_TIMEOUT + Duration::from_secs(1));
        assert_eq!(busy.waiting_on("bad").len(), 1);

        // Another device is unaffected.
        let p = playing.clone();
        let good = Slot::open(&mut busy, "good".into(), move || Ok(Fake(p, Cell::new(false)))).wait(&mut busy).unwrap();
        assert_eq!(playing.load(SeqCst), 1);

        // Trying the bad one again waits for the first attempt, then works.
        let p = playing.clone();
        let retry = Slot::open(&mut busy, "bad".into(), move || Ok(Fake(p, Cell::new(false))));
        thread::sleep(Duration::from_millis(50));
        assert!(retry.poll().is_none());
        drop(release);
        let retry = retry.wait(&mut busy).unwrap();
        assert_eq!(playing.load(SeqCst), 2, "the abandoned stream must not play");
        assert!(busy.waiting_on("bad").is_empty());
        retry.close(&mut busy);
        good.close(&mut busy);
        assert_eq!(playing.load(SeqCst), 0);
    }
}
