import { invoke } from "@tauri-apps/api/core";
import type { DeviceInfo } from "./components/audio";

export interface DeviceLists {
  inputs: DeviceInfo[];
  outputs: DeviceInfo[];
}

let inFlight: Promise<DeviceLists> | null = null;

/** Current audio devices. Callers that overlap share one backend scan. */
export function fetchDevices(): Promise<DeviceLists> {
  if (!inFlight) {
    inFlight = invoke<DeviceLists>("list_devices").finally(() => {
      inFlight = null;
    });
  }
  return inFlight;
}
