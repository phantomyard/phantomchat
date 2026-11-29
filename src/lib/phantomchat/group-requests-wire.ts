/**
 * Marker for phantom group requests (docs/GROUP-REQUESTS.md): a phantom asking
 * the group admin's app to add or remove a phantom, or to rename a session.
 * Lives on its own, and imports nothing, so the receive path can recognise and
 * drop these rumors on every client without pulling in the rest of the feature.
 */
export const GROUP_REQUEST_TAG = 'phantomchat-group-request';

export function isGroupRequestRumor(tags: string[][] | undefined): boolean {
  return Array.isArray(tags) && tags.some((tag) => Array.isArray(tag) && tag[0] === GROUP_REQUEST_TAG);
}

/**
 * Same shape as Local tools traffic, for the same reasons: the `control` tag
 * makes an older PhantomChat client drop it as a control message of no type it
 * knows, and a string `type` other than 'text' keeps phantombot from reading it
 * as a turn. No `group` tag: this is a request ABOUT a group, addressed to one
 * person, and must never be routed as group traffic.
 */
export function groupRequestTags(recipient: string): string[][] {
  return [['p', recipient], [GROUP_REQUEST_TAG, '1'], ['control', 'true']];
}

export function groupRequestContent(message: unknown): string {
  return JSON.stringify({...(message as object), type: GROUP_REQUEST_TAG});
}
