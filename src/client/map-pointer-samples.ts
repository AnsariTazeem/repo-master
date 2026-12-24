/** Only actual pointer moves may schedule a hover hit test. A gesture, camera
 * change or exit discards the previous projection without scheduling work. */
export function createPointerSamples<T>(
  schedule: (callback: () => void) => number,
  cancel: (id: number) => void,
  inspect: (event: T) => void,
) {
  let frame: number | undefined;
  let pending: T | undefined;
  function clear() {
    if (frame !== undefined) cancel(frame);
    frame = undefined;
    pending = undefined;
  }
  function move(event: T) {
    pending = event;
    if (frame !== undefined) return;
    frame = schedule(() => {
      frame = undefined;
      const sample = pending;
      pending = undefined;
      if (sample !== undefined) inspect(sample);
    });
  }
  return { move, clear };
}
