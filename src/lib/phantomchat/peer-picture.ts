import pause from '@helpers/schedulers/pause';
import {renderImageFromUrlPromise} from '@helpers/dom/renderImageFromUrl';

/**
 * How long a contact's kind-0 picture may hold its avatar before the sigil
 * paints instead. A picture already in the HTTP cache decodes well inside it.
 */
export const PEER_PICTURE_GRACE_MS = 150;

/**
 * Paint a contact's picture (from a Blossom host) into `img`, or the fallback
 * (sigil) while it is slow or broken. Every chat row awaits its avatar before
 * a page of rows replaces the loading skeleton, so a slow or dead host must not
 * hold the row past PEER_PICTURE_GRACE_MS (ghost chat list).
 *
 * A decoded picture is authoritative: if it lands late it replaces a fallback
 * already painted, and a fallback still rendering when it lands is dropped.
 *
 * @param paint paints an element; must itself check the caller's cancellation.
 * @param renderFallback resolves to the fallback's painter, or undefined if
 *   the render was cancelled.
 * @returns whether anything was painted.
 */
export async function paintPeerPicture(
  img: HTMLImageElement,
  url: string,
  useCache: boolean | undefined,
  paint: (el: HTMLElement) => void,
  renderFallback: () => Promise<(() => void) | undefined>
): Promise<boolean> {
  // renderImageFromUrlPromise resolves on error too: only a picture that
  // actually decoded counts.
  const decoded = renderImageFromUrlPromise(img, url, useCache).then(() => img.naturalWidth > 0);
  const ready = await Promise.race([decoded, pause(PEER_PICTURE_GRACE_MS).then((): undefined => undefined)]);
  if(ready) {
    paint(img);
    return true;
  }

  let pictureShown = false;
  if(ready === undefined) {
    decoded.then((ok) => {
      if(!ok) return;
      pictureShown = true;
      paint(img);
    });
  }

  const paintFallback = await renderFallback();
  if(pictureShown) return true;
  if(!paintFallback) return false;
  paintFallback();
  return true;
}
