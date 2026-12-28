import type { HostComputerDeviceId } from "@t3tools/contracts";
import { useEffect, useRef } from "react";

/** The id of the computer this runs on. Empty in a browser, which can't control one. */
export function useHostDeviceId() {
  const deviceId = useRef<HostComputerDeviceId | undefined>(undefined);
  useEffect(() => {
    let current = true;
    void window.desktopBridge?.hostControl?.describe().then(
      (computer) => {
        if (current) deviceId.current = computer?.deviceId;
      },
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, []);
  return deviceId;
}
