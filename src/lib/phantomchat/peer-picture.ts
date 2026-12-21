import pause from '@helpers/schedulers/pause';
import {renderImageFromUrlPromise} from '@helpers/dom/renderImageFromUrl';

/**
 * How long a contact's kind-0 picture may hold its avatar before the sigil
 * paints instead. A picture already in the HTTP cache decodes well inside it.
 */
export const PEER_PICTURE_GRACE_MS = 150;

/**
 * Load a contact's picture (from a Blossom host) into `img` without letting it
 * hold the chat list: every row awaits its avatar before a page of rows
 * replaces the loading skeleton, so a slow or dead host would keep the whole
 * page on ghost rows.
 *
 * Calls `onLate` when the picture decodes after the grace period, so the
 * caller can paint it over the sigil it showed meanwhile.
 *
 * @returns true if the picture decoded within the grace period, false if it
 * failed, undefined if it is still loading.
 */
export async function loadPeerPicture(
  img: HTMLImageElement,
  url: string,
  useCache: boolean | undefined,
  onLate: () => void
): Promise<boolean | undefined> {
  // renderImageFromUrlPromise resolves on error too: only a picture that
  // actually decoded counts.
  const decoded = renderImageFromUrlPromise(img, url, useCache).then(() => img.naturalWidth > 0);
  const ready = await Promise.race([decoded, pause(PEER_PICTURE_GRACE_MS).then((): undefined => undefined)]);
  if(ready === undefined) {
    decoded.then((ok) => ok && onLate());
  }

  return ready;
}
