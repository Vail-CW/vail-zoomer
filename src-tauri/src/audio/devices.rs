//! Audio device listing. All scans run on one dedicated thread, so a slow
//! driver can never tie up the UI thread or the async command workers, and
//! requests that arrive during a scan share the next one instead of piling up.

use std::thread;
use std::time::{Duration, Instant};

use crossbeam_channel::{unbounded, Receiver, Sender};

use super::DeviceInfo;
use crate::logln;

/// Scans slower than this are logged.
const SLOW_SCAN: Duration = Duration::from_millis(250);

#[derive(Clone, Default, PartialEq, Debug, serde::Serialize)]
pub struct DeviceLists {
    pub inputs: Vec<DeviceInfo>,
    pub outputs: Vec<DeviceInfo>,
}

type Reply = Box<dyn FnOnce(DeviceLists) + Send>;

/// Handle to the scan thread.
#[derive(Clone)]
pub struct DeviceScanner {
    tx: Sender<Reply>,
}

impl DeviceScanner {
    pub fn spawn() -> Self {
        Self::spawn_with(scan)
    }

    fn spawn_with(scan: impl FnMut() -> DeviceLists + Send + 'static) -> Self {
        let (tx, rx) = unbounded();
        thread::spawn(move || run(rx, scan));
        Self { tx }
    }

    /// `reply` is called on the scan thread with a scan that started after
    /// this request was made.
    pub fn request(&self, reply: impl FnOnce(DeviceLists) + Send + 'static) {
        let _ = self.tx.send(Box::new(reply));
    }
}

fn run(rx: Receiver<Reply>, mut scan: impl FnMut() -> DeviceLists) {
    let mut last: Option<DeviceLists> = None;
    while let Ok(first) = rx.recv() {
        let mut waiting = vec![first];
        waiting.extend(rx.try_iter());

        let started = Instant::now();
        let lists = scan();
        let took = started.elapsed();
        if took >= SLOW_SCAN {
            logln!("[devices] Slow device scan: {} ms", took.as_millis());
        }
        if last.as_ref() != Some(&lists) {
            let names = |l: &[DeviceInfo]| l.iter().map(|d| d.display_name.clone()).collect::<Vec<_>>();
            logln!("[devices] Inputs: {:?}", names(&lists.inputs));
            logln!("[devices] Outputs: {:?}", names(&lists.outputs));
            last = Some(lists.clone());
        }
        for reply in waiting {
            reply(lists.clone());
        }
    }
}

#[cfg(not(windows))]
fn scan() -> DeviceLists {
    DeviceLists { inputs: super::list_input_devices(), outputs: super::list_output_devices() }
}

/// Read endpoint names straight from Windows. cpal's `input_devices()` and
/// `output_devices()` open every endpoint and try dozens of formats on each,
/// which hammers the Windows audio service when done on a timer.
#[cfg(windows)]
fn scan() -> DeviceLists {
    use windows::Win32::Media::Audio::{eCapture, eRender};
    let list = |flow, what| {
        endpoint_names(flow).unwrap_or_else(|e| {
            logln!("[devices] Could not list {} devices: {}", what, e);
            Vec::new()
        })
    };
    DeviceLists { inputs: list(eCapture, "input"), outputs: list(eRender, "output") }
}

#[cfg(windows)]
fn endpoint_names(
    flow: windows::Win32::Media::Audio::EDataFlow,
) -> windows::core::Result<Vec<DeviceInfo>> {
    use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
    use windows::Win32::Media::Audio::{
        IMMDevice, IMMDeviceEnumerator, MMDeviceEnumerator, DEVICE_STATE_ACTIVE,
    };
    use windows::Win32::System::Com::StructuredStorage::PropVariantToStringAlloc;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CLSCTX_ALL, COINIT_MULTITHREADED, STGM_READ,
    };

    // The same friendly name cpal reports, so saved device names keep matching.
    unsafe fn name(device: &IMMDevice) -> windows::core::Result<String> {
        let store = device.OpenPropertyStore(STGM_READ)?;
        let value = store.GetValue(&PKEY_Device_FriendlyName)?;
        let raw = PropVariantToStringAlloc(&value)?;
        let name = String::from_utf16_lossy(raw.as_wide());
        CoTaskMemFree(Some(raw.0 as *const _));
        Ok(name)
    }

    unsafe {
        // Repeat calls on this thread are harmless; the thread lives as long
        // as the app, so there is no matching uninitialize.
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let enumerator: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
        let endpoints = enumerator.EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE)?;
        let mut out = Vec::new();
        for i in 0..endpoints.GetCount()? {
            // A device can vanish mid-scan; skip it and keep the rest.
            if let Ok(name) = endpoints.Item(i).and_then(|d| name(&d)) {
                out.push(DeviceInfo { display_name: name.clone(), internal_name: name });
            }
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    #[test]
    fn requests_during_a_scan_share_the_next_one() {
        let scans = Arc::new(AtomicUsize::new(0));
        let (started_tx, started_rx) = unbounded();
        let (release_tx, release_rx) = unbounded::<()>();
        let counter = Arc::clone(&scans);
        let scanner = DeviceScanner::spawn_with(move || {
            counter.fetch_add(1, Ordering::SeqCst);
            let _ = started_tx.send(());
            let _ = release_rx.recv();
            DeviceLists::default()
        });

        let (done_tx, done_rx) = unbounded();
        let ask = || {
            let tx = done_tx.clone();
            scanner.request(move |_| tx.send(()).unwrap());
        };
        ask();
        started_rx.recv().unwrap();
        for _ in 0..20 {
            ask();
        }
        release_tx.send(()).unwrap();
        release_tx.send(()).unwrap();
        for _ in 0..21 {
            done_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        }
        assert_eq!(scans.load(Ordering::SeqCst), 2);
    }

    /// Saved settings store cpal's names, so ours must be identical.
    #[cfg(windows)]
    #[test]
    fn names_match_cpal() {
        let started = Instant::now();
        let ours = scan();
        let ours_took = started.elapsed();
        let sorted = |l: Vec<DeviceInfo>| {
            let mut n: Vec<_> = l.into_iter().map(|d| d.internal_name).collect();
            n.sort();
            n
        };
        let started = Instant::now();
        // cpal wants its own COM mode, so give it its own thread.
        let (ins, outs) = thread::spawn(|| (super::super::list_input_devices(), super::super::list_output_devices()))
            .join()
            .unwrap();
        println!("scan: ours {:?}, cpal {:?}", ours_took, started.elapsed());
        assert_eq!(sorted(ours.inputs), sorted(ins));
        assert_eq!(sorted(ours.outputs), sorted(outs));
    }
}
