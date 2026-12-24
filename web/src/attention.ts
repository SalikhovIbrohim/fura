import { useEffect, useState } from "react";
import { fetchAttention, type Attention } from "./api";
import type { SectionKey } from "./sections";

/** So often the numbers are read again while nothing is pressed. */
const EVERY_MS = 60_000;

/**
 * How many matters wait for the owner in the sections of the bar: read when a section is opened, when the app comes back
 * to the front, and every minute. An answer that did not come leaves the numbers that were there.
 */
export function useAttention(on: boolean, active: SectionKey): Partial<Attention> {
  const [waiting, setWaiting] = useState<Partial<Attention>>({});
  useEffect(() => {
    if (!on) return setWaiting({});
    let here = true;
    const read = () => {
      if (document.visibilityState !== "visible") return;
      fetchAttention().then(
        (answer) => here && setWaiting(answer),
        () => undefined,
      );
    };
    read();
    const timer = window.setInterval(read, EVERY_MS);
    document.addEventListener("visibilitychange", read);
    return () => {
      here = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", read);
    };
  }, [on, active]);
  return waiting;
}
