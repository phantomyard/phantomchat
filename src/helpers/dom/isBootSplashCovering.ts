/**
 * Whether the inline boot splash (index.html, `#phantomchat-boot-splash`)
 * still covers the app. `window.__hideBootSplash()` first fades it out
 * (`.fade-out`, 300 ms) and then detaches it: from the fade on, the app shows
 * through.
 *
 * Work that only paints decoration (loading skeletons, shimmers) can wait for
 * this to turn false: under the splash nobody sees it, and on a phone those
 * frames are the ones the first chat list is being built in.
 */
export default function isBootSplashCovering(): boolean {
  if(typeof document === 'undefined') return false;
  const splash = document.getElementById('phantomchat-boot-splash');
  return !!splash && !splash.classList.contains('fade-out');
}
