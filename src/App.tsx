import { useEffect, useState, useRef, useCallback } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow, LogicalSize } from "@tauri-apps/api/window";
import { platform } from "@tauri-apps/plugin-os";
import { check, Update } from "@tauri-apps/plugin-updater";

import { Step1KeyerSetup } from "./components/steps/Step1KeyerSetup";
import { Step2VirtualAudio } from "./components/steps/Step2VirtualAudio";
import { Step3AudioSetup } from "./components/steps/Step3AudioSetup";
import { Step4VideoAppTips } from "./components/steps/Step4VideoAppTips";
import { OperationalView } from "./components/main/OperationalView";
import { SettingsSheet } from "./components/main/SettingsSheet";
import { HelpModal } from "./components/main/HelpModal";
import { fetchDevices } from "./deviceLists";
import { TroubleshootingModal } from "./components/main/TroubleshootingModal";
import { Button } from "./components/shared/Button";
import { findVirtualOutput, isVirtualInput } from "./components/audio/audioHelpers";
import { ToastStack, ToastItem, ToastKind } from "./components/shared/Toast";
import { useTheme } from "./hooks/useTheme";

// Device info from backend (friendly name + internal name for selection)
interface DeviceInfo {
  display_name: string;
  internal_name: string;
}

// Settings type matching Rust backend
interface Settings {
  keyer_type: string;
  wpm: number;
  dit_dah_ratio: number;
  weighting: number;
  swap_paddles: boolean;
  sidetone_frequency: number;
  sidetone_volume: number;
  local_sidetone_volume: number;
  sidetone_route: string;
  mic_volume: number;
  mix_mode: string;
  mic_ducking: boolean;
  local_output_device: string | null;
  midi_device: string | null;
  input_device: string | null;
  output_device: string | null;
  linux_audio_setup_completed: boolean;
  sidetone_rise_ms: number;
  buffer_size_mode: "Auto" | "Low" | "Safe";
  theme: "dark" | "light" | "system";
  practice_mode: boolean;
  ui_scale: number;
}

type AudioStatusPayload = {
  state: "running" | "restarting" | "warning" | "error" | "stopped";
  message: string | null;
};
type MidiStatusPayload = {
  connected: boolean;
  device: string | null;
  error: string | null;
};

// Linux virtual audio setup types
interface VirtualAudioStatus {
  exists: boolean;
  audio_system: "PipeWire" | "PulseAudio" | "Unknown";
  pactl_installed: boolean;
}

interface SetupResult {
  success: boolean;
  message: string;
  log: string[];
  devices_created: string[];
}

type OSType = "windows" | "macos" | "linux";
type WizardStep = 1 | 2 | 3 | 4;
type AppMode = "wizard" | "main" | "video-tips";

// Local storage key for wizard completion - version specific.
// Bump this whenever the setup/wizard semantics change in a way that may have
// left earlier users with a mangled audio configuration (orphan PulseAudio
// modules, stale device picks, etc.). Anyone whose stored key is older will
// be sent through the wizard once on next launch so Step 2's setup script
// can sweep the slate clean.
const WIZARD_VERSION = "v3";
const WIZARD_COMPLETE_KEY = `vail-zoomer-wizard-complete-${WIZARD_VERSION}`;
// Device picker opens and window focus also refresh the list, so this can be slow.
const DEVICE_POLL_MS = 10000;

const MIN_WINDOW = { w: 680, h: 600 };

function App() {
  // App mode state
  const [appMode, setAppMode] = useState<AppMode>("wizard");
  const [wizardStep, setWizardStep] = useState<WizardStep>(1);

  // Core state
  const [cwText, setCwText] = useState("");
  const [estimatedWpm, setEstimatedWpm] = useState(0);
  const [isKeyDown, setIsKeyDown] = useState(false);
  const [midiConnected, setMidiConnected] = useState(false);
  const [midiDevices, setMidiDevices] = useState<string[]>([]);
  const [selectedMidiDevice, setSelectedMidiDevice] = useState<string | null>(null);
  const [audioStarted, setAudioStarted] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const [showTroubleshoot, setShowTroubleshoot] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [currentOS, setCurrentOS] = useState<OSType>("windows");

  // Audio device state
  const [inputDevices, setInputDevices] = useState<DeviceInfo[]>([]);
  const [outputDevices, setOutputDevices] = useState<DeviceInfo[]>([]);
  const [selectedInputDevice, setSelectedInputDevice] = useState<string | null>(null);
  const [selectedOutputDevice, setSelectedOutputDevice] = useState<string | null>(null);
  const [selectedLocalDevice, setSelectedLocalDevice] = useState<string | null>(null);
  const [currentElements, setCurrentElements] = useState("");
  const [midiError, setMidiError] = useState<string | null>(null);
  const [compact, setCompact] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [micLevel, setMicLevel] = useState(0);
  const [outputLevel, setOutputLevel] = useState(0);

  // Linux virtual audio setup state (kept for future use)
  const [_showLinuxAudioBanner, setShowLinuxAudioBanner] = useState(false);
  const [_linuxAudioStatus, setLinuxAudioStatus] = useState<VirtualAudioStatus | null>(null);
  const [linuxSetupLog, setLinuxSetupLog] = useState<string[]>([]);
  const [linuxSetupInProgress, setLinuxSetupInProgress] = useState(false);
  const [linuxSetupError, setLinuxSetupError] = useState<string | null>(null);
  const [linuxSetupComplete, setLinuxSetupComplete] = useState(false);
  const [linuxMissingPkgs, setLinuxMissingPkgs] = useState<string[]>([]);
  const [linuxInstallInProgress, setLinuxInstallInProgress] = useState(false);

  // Update state
  const [updateAvailable, setUpdateAvailable] = useState<Update | null>(null);

  // Test recording state
  type TestRecordingState = "idle" | "recording" | "playing";
  const [testRecordingState, setTestRecordingState] = useState<TestRecordingState>("idle");
  const [testRecordingCountdown, setTestRecordingCountdown] = useState(5);
  const [testPlaybackProgress, setTestPlaybackProgress] = useState(0);
  const testRecordingIntervalRef = useRef<number | null>(null);

  // Settings state
  const [settings, setSettings] = useState<Settings>({
    keyer_type: "Straight",
    wpm: 18,
    dit_dah_ratio: 3.0,
    weighting: 0,
    swap_paddles: false,
    sidetone_frequency: 600,
    sidetone_volume: 0.5,
    local_sidetone_volume: 0.3,
    sidetone_route: "Both",
    mic_volume: 1.0,
    mix_mode: "AlwaysMix",
    mic_ducking: false,
    local_output_device: null,
    midi_device: null,
    input_device: null,
    output_device: null,
    linux_audio_setup_completed: false,
    sidetone_rise_ms: 5,
    buffer_size_mode: "Auto",
    theme: "dark",
    practice_mode: false,
    ui_scale: 1.0,
  });
  useTheme(settings.theme);

  // Ref to track current settings synchronously (React state is async)
  const settingsRef = useRef<Settings>(settings);
  const midiConnectedRef = useRef(false);
  // Last virtual output the app routed to. Stops the forced-output effect and
  // the device poll from restarting audio twice for the same device.
  const lastForcedOutputRef = useRef<string | null>(null);

  // Toast helpers. Keyed toasts replace an earlier toast with the same id.
  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);
  const pushToast = useCallback(
    (id: string, kind: ToastKind, message: string, sticky = false) => {
      setToasts((prev) => [
        ...prev.filter((t) => t.id !== id),
        { id, kind, message, sticky },
      ]);
    },
    []
  );

  // Apply the user's UI scale by adjusting the root font size. Tailwind's text
  // and spacing are rem-based, so this enlarges the whole interface uniformly
  // without breaking the fixed-height layout. Clamped to a sane range.
  useEffect(() => {
    const scale = Math.min(1.5, Math.max(1, settings.ui_scale || 1));
    document.documentElement.style.fontSize = `${14 * scale}px`;
  }, [settings.ui_scale]);

  // Keep the fixed (non-scrolling) layout fitting: grow the window minimum
  // proportionally with the UI scale. Skipped in mini mode (own fixed layout).
  useEffect(() => {
    if (compact) return;
    const scale = Math.min(1.5, Math.max(1, settings.ui_scale || 1));
    const minW = Math.round(MIN_WINDOW.w * scale);
    const minH = Math.round(MIN_WINDOW.h * scale);
    (async () => {
      try {
        const win = getCurrentWindow();
        await win.setMinSize(new LogicalSize(minW, minH));
        const [size, factor] = await Promise.all([win.innerSize(), win.scaleFactor()]);
        const logical = size.toLogical(factor);
        if (logical.width < minW || logical.height < minH) {
          await win.setSize(new LogicalSize(Math.max(logical.width, minW), Math.max(logical.height, minH)));
        }
      } catch {
        /* not running inside Tauri */
      }
    })();
  }, [settings.ui_scale, compact]);


  // Ref to track the user's saved mic volume (for restoring after wizard mute)
  const savedMicVolumeRef = useRef<number>(1.0);

  // Check if wizard was completed for this version
  // On Linux, the virtual audio modules are now re-loaded on every login by the
  // user systemd unit installed in Step 2, so the wizard only needs to run again
  // if those modules are missing (fresh install, autostart disabled, etc.).
  useEffect(() => {
    const checkWizardCompletion = async () => {
      const completed = localStorage.getItem(WIZARD_COMPLETE_KEY) === "true";
      if (!completed) return;

      try {
        const os = await platform();
        if (os === "linux") {
          // Skip the wizard only if the virtual audio sink is already loaded.
          // Otherwise we still need Step 2 to recreate it.
          try {
            const status = await invoke<VirtualAudioStatus>("check_linux_virtual_audio");
            if (status.exists) {
              setAppMode("main");
            }
          } catch {
            // Couldn't query — leave in wizard so Step 2 can sort it out.
          }
          return;
        }
        // Non-Linux: localStorage flag is sufficient.
        setAppMode("main");
      } catch {
        // On platform-detect error, default to skipping wizard if it was completed
        setAppMode("main");
      }
    };

    checkWizardCompletion();
  }, []);

  // Initialize on mount
  useEffect(() => {
    const initialize = async () => {
      // Detect OS for platform-specific UI hints
      let detectedOS: OSType = "windows";
      try {
        const os = await platform();
        if (os === "macos") {
          detectedOS = "macos";
        } else if (os === "linux") {
          detectedOS = "linux";
        }
        setCurrentOS(detectedOS);
      } catch {
        // Default to windows if detection fails
      }

      // Load settings from backend first
      const savedSettings = await invoke<Settings>("get_settings");
      settingsRef.current = savedSettings;  // Update ref immediately (sync)
      setSettings(savedSettings);

      // Set saved device selections
      setSelectedInputDevice(savedSettings.input_device);
      setSelectedOutputDevice(savedSettings.output_device);
      setSelectedLocalDevice(savedSettings.local_output_device);

      // The backend auto-connects the MIDI adapter and reports via midi:status.
      // Here we only fetch the list for the Settings device picker.
      setSelectedMidiDevice((prev) => prev ?? savedSettings.midi_device);
      invoke<string[]>("list_midi_devices").then(setMidiDevices).catch(() => {});

      // List audio devices
      const { inputs: inputDeviceList, outputs: outputDeviceList } = await fetchDevices();
      setInputDevices(inputDeviceList);
      setOutputDevices(outputDeviceList);

      // Restore the user's saved mic if it's still present, but never auto-pick
      // one for them — the user chooses their microphone explicitly in Step 3.
      // Virtual devices (VailZoomer/BlackHole/VB-Cable) are routing endpoints,
      // not mics, so they can never be the saved input either.
      const realInputs = inputDeviceList.filter((d) => !isVirtualInput(d));
      // Old versions could save a virtual cable as the mic. Forget it for good,
      // or audio below would start with it even though the picker looks empty.
      const savedInput = savedSettings.input_device;
      if (savedInput && isVirtualInput({ display_name: savedInput, internal_name: savedInput })) {
        savedSettings.input_device = null;
        updateSettings({ input_device: null });
      }
      const savedInputStillValid = savedSettings.input_device
        && realInputs.some((d) => d.internal_name === savedSettings.input_device);
      if (!savedInputStillValid) {
        // Saved mic is gone this session (or none saved): leave nothing
        // selected so the picker shows "Choose a microphone…" instead of
        // silently grabbing a device the user didn't pick. We keep the saved
        // name on disk untouched so it auto-restores if the device returns.
        setSelectedInputDevice(null);
      }

      // The output is forced to the platform's virtual cable (VB-Cable,
      // BlackHole or VailZoomer). There is no user-facing output picker.
      const virtualDevice = findVirtualOutput(outputDeviceList, detectedOS);
      if (virtualDevice) {
        lastForcedOutputRef.current = virtualDevice.internal_name;
        if (savedSettings.output_device !== virtualDevice.internal_name) {
          console.log("[audio] Forcing virtual output:", virtualDevice.display_name);
          savedSettings.output_device = virtualDevice.internal_name;
          updateSettings({ output_device: virtualDevice.internal_name });
        }
        setSelectedOutputDevice(virtualDevice.internal_name);
      }

      // On Linux, check if VailZoomer exists - if not, mute mic to prevent echo
      // and clear stale settings. With the persistent systemd-user-unit setup
      // devices should normally be present every launch, but they can still be
      // absent on first run, after an explicit removal, or if the unit didn't
      // start (e.g. fresh login on a system that needs a reboot).
      if (detectedOS === "linux") {
        const vailZoomerExists = outputDeviceList.some(d =>
          d.internal_name === "VailZoomer" ||
          d.display_name.includes("VailZoomer") ||
          d.display_name.includes("Vail Zoomer")
        );

        if (!vailZoomerExists) {
          const outputWasVailZoomer = savedSettings.output_device?.toLowerCase().includes("vailzoomer");
          if (savedSettings.linux_audio_setup_completed || outputWasVailZoomer) {
            console.log("[audio] VailZoomer not found, resetting Linux audio settings");
            savedSettings.linux_audio_setup_completed = false;
            if (outputWasVailZoomer) {
              savedSettings.output_device = null;
            }
            updateSettings({
              linux_audio_setup_completed: false,
              output_device: outputWasVailZoomer ? null : savedSettings.output_device,
            });
          }

          if (savedSettings.mic_volume > 0) {
            // Mute mic until auto setup is done to prevent feedback echo
            console.log("[audio] VailZoomer not found, muting mic to prevent echo");
            await invoke("set_mic_volume", { volume: 0.0 });
            updateSettings({ mic_volume: 0.0 });
          }
        }
      }

      // On Linux, ensure the virtual devices exist BEFORE we try to open any
      // audio streams. Opening a stream against a non-existent sink (e.g. saved
      // output_device="VailZoomer" but devices not yet loaded) puts cpal /
      // pipewire-pulse in a confused state and the subsequent pactl
      // load-module call has been observed to fail until retry.
      if (detectedOS === "linux") {
        try {
          const status = await invoke<VirtualAudioStatus>("check_linux_virtual_audio");
          setLinuxAudioStatus(status);
          if (status.exists) {
            // Sink already loaded from a previous run — don't re-run setup_linux_virtual_audio
            // when the user lands on Step 2, since reloading the PulseAudio module
            // briefly redirects sidetone to default speakers and causes a feedback pop.
            setLinuxSetupComplete(true);
          } else {
            const missing = await invoke<string[]>("list_linux_missing_prerequisites").catch(() => [] as string[]);
            setLinuxMissingPkgs(missing);
            if (missing.length > 0) {
              setShowLinuxAudioBanner(true);
              try {
                await installLinuxAudioPrereqs();
              } catch (e) {
                console.error("Auto-install of audio prereqs failed:", e);
              }
            } else {
              try {
                await setupLinuxAudio();
              } catch (e) {
                console.error("Auto-setup of virtual audio failed:", e);
                setShowLinuxAudioBanner(true);
              }
            }
          }
        } catch (err) {
          console.error("Failed to check Linux virtual audio:", err);
        }
      }

      // Start audio engine with saved devices (including local sidetone device)
      try {
        await invoke("start_audio_with_all_devices", {
          outputDevice: savedSettings.output_device,
          inputDevice: savedSettings.input_device,
          localDevice: savedSettings.local_output_device,
        });
        setAudioStarted(true);

        // Mute mic during wizard to prevent feedback until user is ready
        const wizardCompleted = localStorage.getItem(WIZARD_COMPLETE_KEY) === "true";
        if (!wizardCompleted) {
          // Save the user's mic volume preference so we can restore it later
          savedMicVolumeRef.current = savedSettings.mic_volume;
          // Mute at backend and update UI so slider shows muted state
          await invoke("set_mic_volume", { volume: 0.0 });
          setSettings(prev => ({ ...prev, mic_volume: 0.0 }));
          settingsRef.current = { ...settingsRef.current, mic_volume: 0.0 };
        }
      } catch (err) {
        console.error("Failed to start audio:", err);
      }

      // Check for updates (all platforms)
      try {
        const update = await check();
        if (update) {
          console.log(`Update available: ${update.version}`);
          setUpdateAvailable(update);
        }
      } catch (err) {
        console.error("Failed to check for updates:", err);
      }
    };

    // Register all event listeners BEFORE initialize() so early backend
    // events (e.g. midi:status from auto-connect) are not missed.
    const unlisteners: Promise<() => void>[] = [
      listen<{ character: string; wpm: number }>("cw:decoded", (event) => {
        setCwText((prev) => prev + event.payload.character);
        setEstimatedWpm(event.payload.wpm);
      }),
      listen<{ down: boolean }>("cw:key", (event) => {
        setIsKeyDown(event.payload.down);
      }),
      listen<{ elements: string }>("cw:element", (event) => {
        setCurrentElements(event.payload.elements);
      }),
      listen<{ mic: number; output: number }>("audio:levels", (event) => {
        setMicLevel(event.payload.mic);
        setOutputLevel(event.payload.output);
      }),
      listen<AudioStatusPayload>("audio:status", (event) => {
        const { state, message } = event.payload;
        if (state === "running") {
          setAudioStarted(true);
          dismissToast("audio-status");
        } else if (state === "restarting") {
          pushToast("audio-status", "warning", message || "Audio device lost, restarting");
        } else if (state === "warning") {
          pushToast("audio-status", "warning", message || "Microphone problem", true);
        } else if (state === "error") {
          pushToast("audio-status", "error", message || "Audio error", true);
        } else if (state === "stopped") {
          dismissToast("audio-status");
        }
      }),
      listen<MidiStatusPayload>("midi:status", (event) => {
        const { connected, device, error } = event.payload;
        const wasConnected = midiConnectedRef.current;
        midiConnectedRef.current = connected;
        setMidiConnected(connected);
        setMidiError(error);
        if (device) setSelectedMidiDevice(device);
        if (connected && !wasConnected) {
          pushToast("midi-status", "success", "Vail Adapter connected");
        } else if (!connected && wasConnected) {
          pushToast("midi-status", "warning", "Vail Adapter disconnected, reconnecting");
        } else if (!connected && error) {
          pushToast("midi-status", "error", error, true);
        }
      }),
      listen<string[]>("midi:devices", (event) => {
        setMidiDevices(event.payload);
      }),
      listen<Settings>("settings:changed", (event) => {
        settingsRef.current = event.payload;
        setSettings(event.payload);
      }),
    ];

    Promise.all(unlisteners).then(() => initialize());

    return () => {
      unlisteners.forEach((u) => u.then((f) => f()));
    };
  }, []);

  // Poll audio devices to detect plug/unplug (e.g. Bluetooth headphones)
  // Also auto-restart audio when the device list changes so streams use the correct device/sample rate
  const prevInputDevicesRef = useRef<string>("");
  const prevOutputDevicesRef = useRef<string>("");
  const pollBusyRef = useRef(false);
  useEffect(() => {
    const interval = setInterval(async () => {
      // Never start a check while the last one (or its restart) is still going.
      if (pollBusyRef.current) return;
      pollBusyRef.current = true;
      try {
        const { inputs: newInputDevices, outputs: newOutputDevices } = await fetchDevices();

        // Build a comparable string of device names
        const newInputKey = newInputDevices.map(d => d.internal_name).sort().join("|");
        const newOutputKey = newOutputDevices.map(d => d.internal_name).sort().join("|");

        const inputChanged = prevInputDevicesRef.current !== "" && prevInputDevicesRef.current !== newInputKey;
        const outputChanged = prevOutputDevicesRef.current !== "" && prevOutputDevicesRef.current !== newOutputKey;

        prevInputDevicesRef.current = newInputKey;
        prevOutputDevicesRef.current = newOutputKey;

        // Always update the device lists so the UI shows current devices
        setInputDevices(newInputDevices);
        setOutputDevices(newOutputDevices);

        // If devices changed and audio is running, restart audio to pick up new default device.
        // The output is always the virtual cable when it is present.
        const forced = findVirtualOutput(newOutputDevices, currentOS);
        if ((inputChanged || outputChanged) && audioStarted) {
          console.log("[audio] Device list changed, restarting audio...");
          try {
            if (forced) lastForcedOutputRef.current = forced.internal_name;
            await invoke("stop_audio");
            await invoke("start_audio_with_all_devices", {
              outputDevice: forced ? forced.internal_name : selectedOutputDevice,
              inputDevice: selectedInputDevice,
              localDevice: selectedLocalDevice,
            });
          } catch (err) {
            console.error("[audio] Failed to restart audio after device change:", err);
          }
        }
      } catch {
        // Ignore errors during polling
      } finally {
        pollBusyRef.current = false;
      }
    }, DEVICE_POLL_MS);

    return () => clearInterval(interval);
  }, [audioStarted, selectedOutputDevice, selectedInputDevice, selectedLocalDevice, currentOS]);

  // Force the virtual cable as the output whenever the device list updates
  // (install finished, driver appeared, saved device went stale).
  useEffect(() => {
    const forced = findVirtualOutput(outputDevices, currentOS);
    if (!forced) return;
    const name = forced.internal_name;
    if (selectedOutputDevice !== name) {
      setSelectedOutputDevice(name);
      updateSettings({ output_device: name });
    }
    if (lastForcedOutputRef.current !== name) {
      lastForcedOutputRef.current = name;
      if (audioStarted) void restartAudio(name, selectedInputDevice);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [outputDevices, currentOS]);

  // Manual adapter pick from Settings. Connection state comes back via midi:status.
  const connectMidi = async (deviceName: string) => {
    try {
      await invoke("connect_midi_device", { deviceName });
      setSelectedMidiDevice(deviceName);
      updateSettings({ midi_device: deviceName });
    } catch (err) {
      console.error("Failed to connect MIDI:", err);
      setMidiError(String(err));
    }
  };

  const refreshMidiDevices = async () => {
    try {
      setMidiDevices(await invoke<string[]>("list_midi_devices"));
    } catch (err) {
      console.error("Failed to list MIDI devices:", err);
    }
  };

  const previewTone = (hz: number) => {
    invoke("play_tone_preview", { frequency: hz, durationMs: 300 }).catch(() => {});
  };

  const setPracticeMode = (enabled: boolean) => {
    updateSettings({ practice_mode: enabled });
    invoke("set_practice_mode", { enabled }).catch((err) =>
      console.error("Failed to set practice mode:", err)
    );
  };

  // Compact / mini mode: small always-on-top window.
  const savedWindowSizeRef = useRef<{ w: number; h: number } | null>(null);
  const toggleCompact = async () => {
    const next = !compact;
    setCompact(next);
    try {
      const win = getCurrentWindow();
      if (next) {
        const [size, factor] = await Promise.all([win.innerSize(), win.scaleFactor()]);
        const logical = size.toLogical(factor);
        savedWindowSizeRef.current = { w: logical.width, h: logical.height };
        await win.setAlwaysOnTop(true);
        await win.setMinSize(new LogicalSize(360, 200));
        await win.setSize(new LogicalSize(420, 260));
      } else {
        const prev = savedWindowSizeRef.current ?? { w: 800, h: 640 };
        const sc = Math.min(1.5, Math.max(1, settings.ui_scale || 1));
        await win.setMinSize(new LogicalSize(Math.round(MIN_WINDOW.w * sc), Math.round(MIN_WINDOW.h * sc)));
        await win.setSize(new LogicalSize(prev.w, prev.h));
        await win.setAlwaysOnTop(false);
      }
    } catch (err) {
      console.error("Failed to change window mode:", err);
    }
  };

  const clearText = () => setCwText("");

  // Test recording handlers
  const startTestRecording = async () => {
    try {
      await invoke("start_test_recording");
      setTestRecordingState("recording");
      setTestRecordingCountdown(5);

      // Start countdown
      testRecordingIntervalRef.current = window.setInterval(async () => {
        setTestRecordingCountdown((prev) => {
          if (prev <= 1) {
            // Stop recording when countdown reaches 0
            stopTestRecording();
            return 0;
          }
          return prev - 1;
        });
      }, 1000);
    } catch (err) {
      console.error("Failed to start test recording:", err);
    }
  };

  const stopTestRecording = async () => {
    // Clear the countdown interval
    if (testRecordingIntervalRef.current) {
      clearInterval(testRecordingIntervalRef.current);
      testRecordingIntervalRef.current = null;
    }

    try {
      await invoke("stop_test_recording");
      // Automatically start playback
      await playTestRecording();
    } catch (err) {
      console.error("Failed to stop test recording:", err);
      setTestRecordingState("idle");
    }
  };

  const playTestRecording = async () => {
    try {
      await invoke("play_test_recording", { localDevice: selectedLocalDevice });
      setTestRecordingState("playing");
      setTestPlaybackProgress(0);

      // Poll for playback progress.
      // IMPORTANT: capture the interval ID in a closure-local so the poll only
      // clears ITSELF, not whatever else might have been written to the shared
      // ref (e.g. a later record-cycle's countdown interval).
      let pollId: number = 0;
      pollId = window.setInterval(async () => {
        try {
          const state = await invoke<{
            is_recording: boolean;
            is_playing: boolean;
            samples_recorded: number;
            sample_rate: number;
            duration_seconds: number;
            playback_progress: number;
          }>("get_test_recording_state");

          setTestPlaybackProgress(state.playback_progress);

          if (!state.is_playing) {
            clearInterval(pollId);
            if (testRecordingIntervalRef.current === pollId) {
              testRecordingIntervalRef.current = null;
            }
            // Only fall back to idle if we're still showing playback —
            // never clobber a fresh "recording" state from a subsequent click.
            setTestRecordingState((prev) => (prev === "playing" ? "idle" : prev));
          }
        } catch (err) {
          console.error("Failed to get test recording state:", err);
        }
      }, 100);
      testRecordingIntervalRef.current = pollId;
    } catch (err) {
      console.error("Failed to play test recording:", err);
      setTestRecordingState("idle");
    }
  };

  const stopTestPlayback = async () => {
    if (testRecordingIntervalRef.current) {
      clearInterval(testRecordingIntervalRef.current);
      testRecordingIntervalRef.current = null;
    }

    try {
      await invoke("stop_test_playback");
    } catch (err) {
      console.error("Failed to stop test playback:", err);
    }
    setTestRecordingState("idle");
  };

  // Restart audio with selected devices and save to settings
  const restartAudio = async (
    outputDevice: string | null,
    inputDevice: string | null,
    localDevice?: string | null
  ) => {
    try {
      await invoke("stop_audio");
      // Use localDevice if provided, otherwise fall back to current selectedLocalDevice
      const effectiveLocalDevice = localDevice !== undefined ? localDevice : selectedLocalDevice;
      await invoke("start_audio_with_all_devices", {
        outputDevice,
        inputDevice,
        localDevice: effectiveLocalDevice,
      });
      setSelectedOutputDevice(outputDevice);
      setSelectedInputDevice(inputDevice);
      setAudioStarted(true);
      updateSettings({ output_device: outputDevice, input_device: inputDevice });
    } catch (err) {
      console.error("Failed to restart audio:", err);
      setAudioStarted(false);
    }
  };

  // Update settings and sync to backend
  // Uses settingsRef to ensure we always have the latest values (React state is async)
  const updateSettings = async (newSettings: Partial<Settings>) => {
    const updated = { ...settingsRef.current, ...newSettings };
    settingsRef.current = updated;
    setSettings(updated);
    try {
      await invoke("update_settings", { settings: updated });
    } catch (err) {
      console.error("Failed to update settings:", err);
    }
  };

  // Complete the wizard
  const completeWizard = async () => {
    localStorage.setItem(WIZARD_COMPLETE_KEY, "true");
    setCwText(""); // Clear any decoded text from testing during wizard

    // Restore mic volume if it was muted during wizard and user didn't adjust it
    const currentMicVol = settingsRef.current.mic_volume;
    if (currentMicVol === 0 && savedMicVolumeRef.current > 0) {
      await updateSettings({ mic_volume: savedMicVolumeRef.current });
    }

    setAppMode("main");
  };

  // In-app install is disabled while the updater pipeline is being fixed.
  // Direct users to the GitHub releases page to download manually.
  const RELEASES_URL = "https://github.com/Vail-CW/vail-zoomer/releases/latest";

  const handleOpenReleases = async () => {
    try {
      await invoke("plugin:shell|open", { path: RELEASES_URL });
    } catch (err) {
      console.error("Failed to open releases page:", err);
      window.open(RELEASES_URL, "_blank");
    }
  };

  // Update banner: slim in-flow bar above whichever screen is showing.
  const updateBanner = updateAvailable ? (
    <div className="flex h-10 shrink-0 items-center gap-3 border-b border-line bg-surface px-4" role="status">
      <span className="min-w-0 flex-1 truncate text-base">
        Update available: v{updateAvailable.version}
      </span>
      <Button variant="primary" onClick={handleOpenReleases}>
        Open releases page
      </Button>
      <Button variant="ghost" onClick={() => setUpdateAvailable(null)}>
        Later
      </Button>
    </div>
  ) : null;

  // Re-query backend device lists. Used whenever a device picker opens and
  // on window focus, so freshly connected Bluetooth/USB hardware shows up
  // without forcing the user to restart the app.
  const refreshDeviceLists = async () => {
    try {
      const { inputs: inputDeviceList, outputs: outputDeviceList } = await fetchDevices();
      setInputDevices(inputDeviceList);
      setOutputDevices(outputDeviceList);
    } catch (err) {
      console.error("Failed to refresh device lists:", err);
    }
  };

  // Note in the log when the page itself stalls, to tell a frozen UI apart from
  // a frozen window thread (which the backend watches).
  useEffect(() => {
    const TICK_MS = 1000;
    let last = performance.now();
    let wasHidden = document.hidden;
    const onVisibility = () => { wasHidden = true; };
    document.addEventListener("visibilitychange", onVisibility);
    const id = setInterval(() => {
      const now = performance.now();
      const late = now - last - TICK_MS;
      last = now;
      // Hidden pages get throttled timers; that is not a stall.
      if (late > 750 && !wasHidden) {
        invoke("log_from_ui", { message: `Page stalled for ${Math.round(late)} ms` }).catch(() => {});
      }
      wasHidden = document.hidden;
    }, TICK_MS);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  // Refresh device lists when the user switches back to the app — handles the
  // "I just connected my BT headphones, alt-tabbed back" case.
  useEffect(() => {
    const onFocus = () => { void refreshDeviceLists(); };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  // Setup Linux virtual audio
  const setupLinuxAudio = async () => {
    setLinuxSetupInProgress(true);
    setLinuxSetupError(null);
    setLinuxSetupLog(["Starting virtual audio setup..."]);

    try {
      // Run the setup and get verbose result
      const result = await invoke<SetupResult>("setup_linux_virtual_audio");
      setLinuxSetupLog(result.log);

      if (!result.success) {
        setLinuxSetupError(result.message);
        return;
      }

      // Refresh device lists to include newly created VailZoomer devices
      setLinuxSetupLog(prev => [...prev, "Refreshing device lists..."]);
      const { inputs: inputDeviceList, outputs: outputDeviceList } = await fetchDevices();
      setInputDevices(inputDeviceList);
      setOutputDevices(outputDeviceList);

      // Auto-select VailZoomer as output device
      const vailZoomerDevice = outputDeviceList.find(d =>
        d.internal_name === "VailZoomer" ||
        d.display_name.includes("VailZoomer") ||
        d.display_name.includes("Vail Zoomer")
      );

      if (vailZoomerDevice) {
        setLinuxSetupLog(prev => [...prev, `OK: Found VailZoomer device: ${vailZoomerDevice.display_name}`]);
        setSelectedOutputDevice(vailZoomerDevice.internal_name);

        // Unmute mic now that VailZoomer is set up (prevents feedback echo)
        const newMicVolume = settings.mic_volume === 0 ? 1.0 : settings.mic_volume;
        await invoke("set_mic_volume", { volume: newMicVolume });

        updateSettings({
          linux_audio_setup_completed: true,
          output_device: vailZoomerDevice.internal_name,
          mic_volume: newMicVolume
        });

        // Restart audio with the new VailZoomer device to ensure proper initialization
        setLinuxSetupLog(prev => [...prev, "Initializing audio routing..."]);
        try {
          await invoke("stop_audio");
          await invoke("start_audio_with_all_devices", {
            outputDevice: vailZoomerDevice.internal_name,
            inputDevice: selectedInputDevice,
            localDevice: selectedLocalDevice,
          });
          setLinuxSetupLog(prev => [...prev, "OK: Audio routing active"]);
        } catch (err) {
          console.error("Failed to restart audio after setup:", err);
          setLinuxSetupLog(prev => [...prev, `Warning: Audio restart failed: ${err}`]);
        }
      } else {
        setLinuxSetupLog(prev => [...prev, "Warning: VailZoomer device not found in device list"]);
        updateSettings({ linux_audio_setup_completed: true });
      }

      setLinuxSetupComplete(true);
      setLinuxSetupLog(prev => [...prev, "", "Setup complete! Virtual audio is ready."]);
    } catch (err) {
      const errorMsg = String(err);
      setLinuxSetupError(errorMsg);
      setLinuxSetupLog(prev => [...prev, `Error: ${errorMsg}`]);
    } finally {
      // After every setup attempt (success or failure), refresh the list of
      // missing prerequisites so the UI can offer a one-click "Install" path
      // if anything's still missing.
      try {
        const missing = await invoke<string[]>("list_linux_missing_prerequisites");
        setLinuxMissingPkgs(missing);
      } catch {
        setLinuxMissingPkgs([]);
      }
      setLinuxSetupInProgress(false);
    }
  };

  // Auto-install missing audio prerequisites via pkexec (one polkit dialog,
  // no terminal). Re-runs setupLinuxAudio automatically on success.
  type InstallResult = { success: boolean; message: string; log: string[]; used_graphical_auth: boolean };
  const installLinuxAudioPrereqs = async () => {
    setLinuxInstallInProgress(true);
    setLinuxSetupError(null);
    setLinuxSetupLog(prev => [...prev, "", "Installing missing audio packages..."]);
    try {
      const result = await invoke<InstallResult>("install_linux_audio_prerequisites");
      setLinuxSetupLog(prev => [...prev, ...result.log]);

      if (!result.success) {
        setLinuxSetupError(result.message);
        if (!result.used_graphical_auth) {
          setLinuxSetupLog(prev => [
            ...prev,
            "No graphical sudo available. Run the manual command in a terminal.",
          ]);
        }
        return;
      }

      // Recheck what's missing, then auto-retry setup.
      try {
        const missing = await invoke<string[]>("list_linux_missing_prerequisites");
        setLinuxMissingPkgs(missing);
      } catch {
        setLinuxMissingPkgs([]);
      }
      setLinuxSetupLog(prev => [...prev, "", "Retrying audio setup..."]);
      await setupLinuxAudio();
    } catch (err) {
      const msg = String(err);
      setLinuxSetupError(msg);
      setLinuxSetupLog(prev => [...prev, `Error: install failed: ${msg}`]);
    } finally {
      setLinuxInstallInProgress(false);
    }
  };

  // Render based on app mode
  if (appMode === "wizard") {
    return (
      <>
        {updateBanner}
        {wizardStep === 1 && (
          <Step1KeyerSetup
            midiDevices={midiDevices}
            selectedMidiDevice={selectedMidiDevice}
            keyerType={settings.keyer_type}
            wpm={settings.wpm}
            sidetoneFrequency={settings.sidetone_frequency}
            midiConnected={midiConnected}
            isKeyDown={isKeyDown}
            onSelectMidiDevice={connectMidi}
            onKeyerTypeChange={(type) => updateSettings({ keyer_type: type })}
            onWpmChange={(wpm) => updateSettings({ wpm })}
            onSidetoneFrequencyChange={(freq) => updateSettings({ sidetone_frequency: freq })}
            onNext={() => setWizardStep(2)}
          />
        )}
        {wizardStep === 2 && (
          <Step2VirtualAudio
            currentOS={currentOS}
            outputDevices={outputDevices}
            onBack={() => setWizardStep(1)}
            onNext={() => setWizardStep(3)}
            onSetupLinuxAudio={currentOS === "linux" ? setupLinuxAudio : undefined}
            onInstallLinuxAudioPrereqs={currentOS === "linux" ? installLinuxAudioPrereqs : undefined}
            linuxSetupInProgress={linuxSetupInProgress}
            linuxSetupComplete={linuxSetupComplete}
            linuxSetupError={linuxSetupError}
            linuxSetupLog={linuxSetupLog}
            linuxMissingPkgs={linuxMissingPkgs}
            linuxInstallInProgress={linuxInstallInProgress}
          />
        )}
        {wizardStep === 3 && (
          <Step3AudioSetup
            inputDevices={inputDevices}
            outputDevices={outputDevices}
            selectedInputDevice={selectedInputDevice}
            selectedLocalDevice={selectedLocalDevice}
            sidetoneRoute={settings.sidetone_route}
            micLevel={micLevel}
            micVolume={settings.mic_volume}
            currentOS={currentOS}
            onInputDeviceChange={(device) => restartAudio(selectedOutputDevice, device)}
            onLocalDeviceChange={(device) => {
              setSelectedLocalDevice(device);
              updateSettings({ local_output_device: device });
              restartAudio(selectedOutputDevice, selectedInputDevice, device);
            }}
            onSidetoneRouteChange={async (route) => {
              console.log("[Step3] Sidetone route changing to:", route);
              console.log("[Step3] Current selectedLocalDevice:", selectedLocalDevice);
              console.log("[Step3] Current selectedOutputDevice:", selectedOutputDevice);
              console.log("[Step3] Current selectedInputDevice:", selectedInputDevice);

              await updateSettings({ sidetone_route: route });

              // When switching to "Both", auto-select first non-VailZoomer output device as local
              let localDev = selectedLocalDevice;
              if (route === "Both" && !selectedLocalDevice) {
                console.log("[Step3] No local device selected, auto-selecting first non-VailZoomer device");
                console.log("[Step3] Available output devices:", outputDevices.map(d => d.internal_name));
                const firstLocalDevice = outputDevices.find(d =>
                  !d.internal_name.toLowerCase().includes("vailzoomer") &&
                  !d.display_name.toLowerCase().includes("vail zoomer") &&
                  !d.internal_name.toLowerCase().includes("blackhole") &&
                  !d.display_name.toLowerCase().includes("blackhole")
                );
                if (firstLocalDevice) {
                  localDev = firstLocalDevice.internal_name;
                  console.log("[Step3] Auto-selected local device:", localDev);
                  setSelectedLocalDevice(localDev);
                  await updateSettings({ local_output_device: localDev });
                } else {
                  console.log("[Step3] WARNING: No non-VailZoomer output device found!");
                }
              }

              console.log("[Step3] Restarting audio with localDev:", localDev);
              await restartAudio(selectedOutputDevice, selectedInputDevice, localDev);
              console.log("[Step3] Audio restart complete");
            }}
            onMicVolumeChange={(vol) => updateSettings({ mic_volume: vol })}
            onBack={() => setWizardStep(2)}
            onNext={() => setWizardStep(4)}
            onRefreshDevices={refreshDeviceLists}
          />
        )}
        {wizardStep === 4 && (
          <Step4VideoAppTips
            onBack={() => setWizardStep(3)}
            onComplete={completeWizard}
            currentOS={currentOS}
          />
        )}
      </>
    );
  }

  if (appMode === "video-tips") {
    return (
      <>
        {updateBanner}
        <Step4VideoAppTips
          onBack={() => setAppMode("main")}
          onComplete={() => setAppMode("main")}
          currentOS={currentOS}
          standalone
        />
      </>
    );
  }

  // Re-run the first-time wizard from the Settings sheet's "Re-run setup" link.
  const rerunWizard = () => {
    localStorage.removeItem(WIZARD_COMPLETE_KEY);
    setShowSettings(false);
    setWizardStep(1);
    setAppMode("wizard");
  };

  // Open the install flow for the virtual cable (wizard step 2) from the main
  // screen or Settings. Does not clear the wizard-complete flag.
  const openOutputSetup = () => {
    setShowSettings(false);
    setWizardStep(2);
    setAppMode("wizard");
  };

  // Main operational view
  return (
    <>
      {updateBanner}
      <OperationalView
        midiConnected={midiConnected}
        audioStarted={audioStarted}
        isKeyDown={isKeyDown}
        estimatedWpm={estimatedWpm}
        selectedMidiDevice={selectedMidiDevice}
        selectedInputDevice={selectedInputDevice}
        inputDevices={inputDevices}
        cwText={cwText}
        onClearCwText={clearText}
        micLevel={micLevel}
        outputLevel={outputLevel}
        micDucking={settings.mic_ducking}
        onMicDuckingChange={(enabled) => updateSettings({ mic_ducking: enabled })}
        sidetoneRoute={settings.sidetone_route}
        selectedLocalDevice={selectedLocalDevice}
        outputDevices={outputDevices}
        currentOS={currentOS}
        onSetupOutput={openOutputSetup}
        keyerType={settings.keyer_type}
        wpm={settings.wpm}
        sidetoneFrequency={settings.sidetone_frequency}
        onKeyerTypeChange={(type) => updateSettings({ keyer_type: type })}
        onWpmChange={(wpm) => updateSettings({ wpm })}
        onSidetoneFrequencyChange={(freq) => updateSettings({ sidetone_frequency: freq })}
        onOpenVideoTips={() => setAppMode("video-tips")}
        onOpenSettings={() => setShowSettings(true)}
        onOpenHelp={() => setShowHelp(true)}
        onOpenTroubleshoot={() => setShowTroubleshoot(true)}
        testRecordingState={testRecordingState}
        testRecordingCountdown={testRecordingCountdown}
        testPlaybackProgress={testPlaybackProgress}
        onStartTestRecording={startTestRecording}
        onStopTestRecording={stopTestRecording}
        onStopTestPlayback={stopTestPlayback}
        midiError={midiError}
        currentElements={currentElements}
        compact={compact}
        onToggleCompact={toggleCompact}
        practiceMode={settings.practice_mode}
        onPracticeModeChange={setPracticeMode}
        onPreviewTone={previewTone}
      />

      {showSettings && (
        <SettingsSheet
          midiDevices={midiDevices}
          selectedMidiDevice={selectedMidiDevice}
          midiConnected={midiConnected}
          inputDevices={inputDevices}
          outputDevices={outputDevices}
          selectedInputDevice={selectedInputDevice}
          selectedLocalDevice={selectedLocalDevice}
          micLevel={micLevel}
          currentOS={currentOS}
          keyerType={settings.keyer_type}
          wpm={settings.wpm}
          sidetoneFrequency={settings.sidetone_frequency}
          sidetoneVolume={settings.sidetone_volume}
          micVolume={settings.mic_volume}
          micDucking={settings.mic_ducking}
          sidetoneRoute={settings.sidetone_route}
          uiScale={settings.ui_scale}
          onUiScaleChange={(scale) => updateSettings({ ui_scale: scale })}
          onSelectMidiDevice={connectMidi}
          onInputDeviceChange={(device) => restartAudio(selectedOutputDevice, device)}
          onLocalDeviceChange={(device) => {
            setSelectedLocalDevice(device);
            updateSettings({ local_output_device: device });
            restartAudio(selectedOutputDevice, selectedInputDevice, device);
          }}
          onSidetoneRouteChange={async (route) => {
            await updateSettings({ sidetone_route: route });
            let localDev = selectedLocalDevice;
            if (route === "Both" && !selectedLocalDevice) {
              const firstLocalDevice = outputDevices.find(d =>
                !d.internal_name.toLowerCase().includes("vailzoomer") &&
                !d.display_name.toLowerCase().includes("vail zoomer") &&
                !d.internal_name.toLowerCase().includes("blackhole") &&
                !d.display_name.toLowerCase().includes("blackhole") &&
                !d.internal_name.toLowerCase().includes("cable") &&
                !d.display_name.toLowerCase().includes("cable")
              );
              if (firstLocalDevice) {
                localDev = firstLocalDevice.internal_name;
                setSelectedLocalDevice(localDev);
                await updateSettings({ local_output_device: localDev });
              }
            }
            await restartAudio(selectedOutputDevice, selectedInputDevice, localDev);
          }}
          onKeyerTypeChange={(type) => updateSettings({ keyer_type: type })}
          onWpmChange={(wpm) => updateSettings({ wpm })}
          onSidetoneFrequencyChange={(freq) => updateSettings({ sidetone_frequency: freq })}
          onSidetoneVolumeChange={(vol) => updateSettings({ sidetone_volume: vol })}
          onMicVolumeChange={(vol) => updateSettings({ mic_volume: vol })}
          onMicDuckingChange={(enabled) => updateSettings({ mic_ducking: enabled })}
          onRefreshDevices={refreshDeviceLists}
          onRefreshMidiDevices={refreshMidiDevices}
          onPreviewTone={previewTone}
          theme={settings.theme}
          sidetoneRiseMs={settings.sidetone_rise_ms}
          bufferSizeMode={settings.buffer_size_mode}
          onThemeChange={(theme) => updateSettings({ theme })}
          onSidetoneRiseMsChange={(ms) => {
            updateSettings({ sidetone_rise_ms: ms });
            invoke("set_sidetone_rise_ms", { ms }).catch(() => {});
          }}
          onBufferSizeModeChange={(mode) => {
            updateSettings({ buffer_size_mode: mode });
            invoke("set_buffer_size_mode", { mode }).catch(() => {});
          }}
          onSetupOutput={openOutputSetup}
          onRerunSetup={rerunWizard}
          onClose={() => setShowSettings(false)}
        />
      )}

      <ToastStack toasts={toasts} onDismiss={dismissToast} />

      {showHelp && <HelpModal onClose={() => setShowHelp(false)} />}
      {showTroubleshoot && (
        <TroubleshootingModal
          onClose={() => setShowTroubleshoot(false)}
          onOpenSettings={() => setShowSettings(true)}
        />
      )}
    </>
  );
}

export default App;
