/**
 * True when the device has a precise pointer (mouse or touchpad), checked at
 * call time so a mouse plugged in later still counts.
 *
 * A touchscreen laptop has BOTH this and touch support (IS_TOUCH_SUPPORTED).
 * Code that picks touch OR mouse from IS_TOUCH_SUPPORTED alone ignores the
 * mouse on those machines, so it uses this to listen to both.
 */
export default function hasFinePointer(): boolean {
  try {
    return typeof matchMedia === 'function' && matchMedia('(any-pointer: fine)').matches;
  } catch{
    return false;
  }
}
