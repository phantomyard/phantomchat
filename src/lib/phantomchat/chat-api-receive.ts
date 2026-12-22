/**
 * chat-api-receive.ts
 *
 * Handles incoming relay messages: delete notifications, group routing,
 * self-echo handling (multi-device), unknown sender auto-add, message
 * parsing, dedup, store persistence, and delivery receipts.
 *
 * Extracted from ChatAPI.handleRelayMessage for testability.
 * Each step is a pure function that can be unit tested.
 */

import {vaultSecretPlaceholderForWire} from './vault-secret';
import {DecryptedMessage} from './nostr-relay';
import {getMessageStore, StoredMessage} from './message-store';
import {getMessageRequestStore} from './message-requests';
import {contactsSettled, holdUntilContactsSettled, isLocalPhantom} from './sender-gate';
import {isControlEvent, getGroupIdFromRumor} from './group-control-messages';
import {getMsSlotFromTags} from './nostr-crypto';
import {isVoiceModelsRumor, handleVoiceModelsRumor} from './voice-models-remote';
import {isLocalToolsRumor} from './local-tools-wire';
import {isGroupRequestRumor} from './group-requests-wire';
import {isSyncNudgeRumor, parseSyncNudge, SYNC_NUDGE_DEVICE_ID, SYNC_NUDGE_MAX_AGE_SECONDS} from './sync-nudge';
import {handleSyncNudge} from './phantomchat-sync-triggers';
import {waveformToBase64} from './phantomchat-media-shape';
import {matchGateEnvelope, resolveGatePlaceholder} from './gate-envelope';
import type {ChatMessage, ChatMessageType} from './chat-api';

/** Payload for an incoming edit notification */
export interface IncomingEdit {
  originalAppMessageId: string;
  newContent: string;
  editedAt: number;
  senderPubkey: string;
}

/** Context injected by ChatAPI for receive handler */
export interface ReceiveContext {
  ownId: string;
  history: ChatMessage[];
  activePeer: string | null;
  deliveryTracker: {
    sendDeliveryReceipt(eventId: string, sender: string): Promise<void>;
  } | null;
  offlineQueue: {acknowledge(id: string): void} | null;
  onMessage: ((msg: ChatMessage) => void) | null;
  onEdit: ((edit: IncomingEdit) => void) | null;
  /**
   * Re-run this message through the receive path later. The sender gate uses
   * it to replay an unknown sender's message once contacts sync has settled
   * (sender-gate.ts). Without it an unknown sender is dropped at once.
   */
  replay?: (msg: DecryptedMessage) => Promise<unknown> | unknown;
  log: {
    (...args: any[]): void;
    warn(...args: any[]): void;
    error(...args: any[]): void;
  };
}

/** Result of processing a relay message */
export type ReceiveResult =
  | {action: 'skipped'; reason: string}
  | {action: 'held'; reason: string}
  | {action: 'deleted'; conversationId: string}
  | {action: 'routed_group'; groupId: string}
  | {action: 'routed_control'}
  | {action: 'echo_skipped'; id: string}
  | {action: 'echo_saved'; id: string}
  | {action: 'duplicate'; id: string}
  | {action: 'edited'; originalAppMessageId: string}
  | {action: 'received'; message: ChatMessage};

// ─── Step functions (testable individually) ────────────────────

/**
 * Check if the rumor tags carry a PhantomChat edit marker.
 * Returns the original app-level message ID being edited, or null if not an edit.
 *
 * Tag shape: ['phantomchat-edit', '<appMessageId>']
 *
 * The original ID is the application-level message ID (format `chat-<timestamp>-<n>`),
 * NOT the Nostr rumor hex. Using the app id keeps lookup consistent across sender
 * and receiver stores (sender's row is keyed by app id, receiver's row carries it
 * in the appMessageId field).
 */
export function isEditMessage(tags: string[][] | undefined): {originalAppMessageId: string} | null {
  if(!tags || !Array.isArray(tags)) return null;
  for(const tag of tags) {
    if(!Array.isArray(tag) || tag.length < 2) continue;
    if(tag[0] !== 'phantomchat-edit') continue;
    const id = tag[1];
    if(typeof id !== 'string') continue;
    if(!/^chat-\d+-\d+$/.test(id)) continue;
    return {originalAppMessageId: id};
  }
  return null;
}

/**
 * Check if the rumor tags carry a NIP-10 reply marker.
 * Returns the eventId of the message being replied to, or null otherwise.
 *
 * Tag shape: `['e', '<rumorEventId>', '<relayUrl-or-empty>', 'reply']`.
 * Per nostr-crypto.ts:127-139 we always set position 4 to 'reply' for our
 * own outgoing replies; we accept missing position 4 for forward-compat
 * with NIP-10 'positional' tag readings.
 */
export function isReplyMessage(tags: string[][] | undefined): {replyToEventId: string} | null {
  if(!tags || !Array.isArray(tags)) return null;
  for(const tag of tags) {
    if(!Array.isArray(tag) || tag.length < 2) continue;
    if(tag[0] !== 'e') continue;
    const marker = tag[3];
    // Only accept explicit 'reply' marker — 'mention' / 'root' carry different
    // semantics and should not surface as a quote header.
    if(marker !== 'reply') continue;
    const id = tag[1];
    if(typeof id !== 'string' || id.length !== 64) continue;
    return {replyToEventId: id};
  }
  return null;
}

/** Check if the message is a delete notification */
export function isDeleteNotification(content: string): {eventIds: string[]} | null {
  try {
    const parsed = JSON.parse(content);
    if(parsed.type === 'delete-notification' && Array.isArray(parsed.eventIds)) {
      return {eventIds: parsed.eventIds};
    }
  } catch{
    // Not JSON
  }
  return null;
}

/** Parse message content — handles JSON and plaintext */
export function parseMessageContent(content: string): {id?: string; content: string; type?: string} {
  // A secret for a phantom's vault (vault-secret.ts) is never shown or stored:
  // every device that reads the envelope keeps only the placeholder text.
  const secretPlaceholder = vaultSecretPlaceholderForWire(content);
  if(secretPlaceholder !== null) {
    let id: string | undefined;
    try {
      id = JSON.parse(content).id;
    } catch{ /* unreachable: the placeholder check parsed it */ }
    return {id, content: secretPlaceholder, type: 'text'};
  }
  try {
    const parsed = JSON.parse(content);
    return {
      id: parsed.id,
      content: parsed.content || content,
      type: parsed.type
    };
  } catch{
    return {content, type: 'text'};
  }
}

/**
 * Extract file metadata from a rumor. Normally a kind 15 rumor, but we also
 * accept kind 14 rumors whose parsed.content JSON carries {url, sha256}
 * (current PhantomChat sender publishes everything as kind 14 for historical
 * reasons — see chat-api.ts sendMessage; upgrading the wire kind is a
 * protocol follow-up that doesn't affect the receive path).
 */
export function extractFileMetadata(
  parsed: any,
  _rumorKind?: number
): ChatMessage['fileMetadata'] | undefined {
  try {
    const fileParsed = typeof parsed.content === 'string' ? JSON.parse(parsed.content) : parsed;
    if(fileParsed.url && fileParsed.sha256 && fileParsed.key && fileParsed.iv) {
      // Accept both `servers` and legacy `mirrors` field names.
      const rawServers = Array.isArray(fileParsed.servers) ? fileParsed.servers :
        (Array.isArray(fileParsed.mirrors) ? fileParsed.mirrors : undefined);
      const servers = rawServers ?
        rawServers.filter((u: unknown): u is string => typeof u === 'string' && u.startsWith('http')) :
        undefined;
      return {
        url: fileParsed.url,
        sha256: fileParsed.sha256,
        mimeType: fileParsed.mimeType || 'application/octet-stream',
        size: fileParsed.size || 0,
        width: fileParsed.width,
        height: fileParsed.height,
        keyHex: fileParsed.key || fileParsed.keyHex || '',
        ivHex: fileParsed.iv || fileParsed.ivHex || '',
        duration: typeof fileParsed.duration === 'number' ? fileParsed.duration : undefined,
        waveform: waveformToBase64(fileParsed.waveform),
        caption: typeof fileParsed.caption === 'string' && fileParsed.caption ? fileParsed.caption : undefined,
        // Authoritative sender-tagged media class (image/video/voice/file).
        // Absent on pre-`mediaType` messages → buildPhantomChatMedia falls
        // back to the mime/duration heuristic.
        mediaType: fileParsed.mediaType === 'image' || fileParsed.mediaType === 'video' ||
          fileParsed.mediaType === 'voice' || fileParsed.mediaType === 'file' ?
          fileParsed.mediaType : undefined,
        ...(servers && servers.length ? {servers} : {})
      };
    }
  } catch{
    // Failed to parse file metadata
  }
  return undefined;
}

/** Check if message is a duplicate in history */
export function isDuplicate(history: ChatMessage[], msg: DecryptedMessage, chatId: string): boolean {
  return history.some(m => m.relayEventId === msg.id) ||
    history.some(m => m.id === chatId);
}

/**
 * Max skew (seconds) between rumor.created_at and wall-clock before we drop
 * the message. 3 days covers legitimate clock drift / seal randomization
 * (NIP-17 seals randomize created_at within ~48h) while rejecting attackers
 * who pin messages to the future to keep them at the top of the chat list.
 */
export const MAX_CREATED_AT_SKEW_SECONDS = 3 * 86400;

/**
 * Returns true if the rumor's created_at is within the accepted window.
 * Anything farther than `MAX_CREATED_AT_SKEW_SECONDS` from wall clock is
 * rejected — this blocks "pin-to-top forever" attacks (far-future timestamps)
 * as well as obvious replay/backdated garbage.
 */
export function isCreatedAtInWindow(createdAt: number, nowSeconds?: number): boolean {
  if(typeof createdAt !== 'number' || !Number.isFinite(createdAt)) return false;
  const now = nowSeconds ?? Math.floor(Date.now() / 1000);
  return Math.abs(createdAt - now) <= MAX_CREATED_AT_SKEW_SECONDS;
}

/**
 * Does this rumor open (or continue) a chat with me? True for a 1:1 message
 * and for a group_create; false for traffic into an existing group (gated by
 * GroupAPI membership) and for other group controls (they need a live group).
 */
export function opensChatWithMe(msg: Pick<DecryptedMessage, 'content' | 'tags'>): boolean {
  const rumor = {tags: msg.tags || []};
  if(isControlEvent(rumor)) {
    try {
      return JSON.parse(msg.content)?.type === 'group_create';
    } catch{
      return false;
    }
  }
  return !getGroupIdFromRumor(rumor);
}

// ─── Main handler ──────────────────────────────────────────────

/**
 * Process an incoming relay message.
 * Returns a result describing what happened (for logging/testing).
 */
export async function handleRelayMessage(
  msg: DecryptedMessage,
  ctx: ReceiveContext
): Promise<ReceiveResult> {
  // 0. Reject rumors whose `created_at` is too far from wall-clock. A sender
  //    can otherwise set `created_at = now + 10y` to pin the message to the
  //    top of the chat list forever, or backdate to bury follow-ups. The
  //    skew window (3 days) accommodates NIP-17 seal randomization plus
  //    legitimate clock drift; anything outside is dropped silently.
  if(!isCreatedAtInWindow(msg.timestamp)) {
    ctx.log.warn(
      '[ChatAPI] dropping message with out-of-window created_at:',
      msg.timestamp,
      'from:', msg.from?.slice(0, 8) + '...'
    );
    return {action: 'skipped', reason: 'created_at_out_of_window'};
  }

  // 0a. Block gate — FIRST, before any handler can act on the event. A sender
  //     the principal blocked or DELETED as a contact (isContactDeleted: the
  //     durable delete row, cleared only by a deliberate re-add) is dropped
  //     here: DMs, group invites, group messages, phantom group requests,
  //     Local tools and voice-model traffic alike. Local phantoms get no pass
  //     either — deleting one means it is gone. My own devices are never
  //     blocked. A lookup error is logged and fails open (losing every message
  //     on a broken IndexedDB is worse), but the lookups are memory-cached.
  if(msg.from !== ctx.ownId) {
    let blocked = false;
    try {
      blocked = await getMessageRequestStore().isBlocked(msg.from);
    } catch(err) {
      ctx.log.warn('[ChatAPI] block gate lookup failed:', err);
    }
    if(blocked) return {action: 'skipped', reason: 'blocked'};
  }

  if(isVoiceModelsRumor(msg.tags)) {
    if(msg.from !== ctx.ownId) handleVoiceModelsRumor(msg);
    return {action: 'skipped', reason: 'voice_models_control'};
  }

  // 0b. Local tools traffic (phantombot #747) is never a chat message. It is
  //     taken off here, before anything can render it, on every client; only
  //     the desktop app acts on it. Not awaited: a tool call can run minutes.
  if(isLocalToolsRumor(msg.tags)) {
    if(msg.from !== ctx.ownId) {
      void import('./local-tools').then(({handleLocalToolsRumor}) => handleLocalToolsRumor(msg))
      .catch((err) => ctx.log.warn('[ChatAPI] local tools message failed:', err));
    }
    return {action: 'skipped', reason: 'local_tools'};
  }

  // 0b2. Phantom group requests (docs/GROUP-REQUESTS.md) are never a chat
  //      message either. A phantom asks this account, as the group's admin,
  //      to add or remove a phantom or rename a session; group-requests.ts
  //      checks the rules and answers. Not awaited: the change publishes.
  if(isGroupRequestRumor(msg.tags)) {
    if(msg.from !== ctx.ownId) {
      void import('./group-requests').then(({handleGroupRequestRumor}) => handleGroupRequestRumor(msg))
      .catch((err) => ctx.log.warn('[ChatAPI] group request failed:', err));
    }
    return {action: 'skipped', reason: 'group_request'};
  }

  // 0c. Sync nudge from another of my devices (sync-nudge.ts): reconcile now.
  //     Never a chat message. Only my own pubkey may nudge, my own device's
  //     nudge is ignored, and a stale relay replay asks for nothing.
  if(isSyncNudgeRumor(msg.tags)) {
    const nudge = parseSyncNudge(msg.tags, msg.content);
    const fresh = Math.abs(Math.floor(Date.now() / 1000) - msg.timestamp) <= SYNC_NUDGE_MAX_AGE_SECONDS;
    if(nudge && msg.from === ctx.ownId && nudge.deviceId !== SYNC_NUDGE_DEVICE_ID && fresh) {
      handleSyncNudge(nudge.domain);
    }
    return {action: 'skipped', reason: 'sync_nudge'};
  }

  // 1. Check for delete notification
  const deleteNotif = isDeleteNotification(msg.content);
  if(deleteNotif) {
    const store = getMessageStore();
    const conversationId = store.getConversationId(ctx.ownId, msg.from);
    await store.deleteMessages(conversationId, deleteNotif.eventIds);
    return {action: 'deleted', conversationId};
  }

  // 1b. Check for edit marker tag — handle in place, do NOT create a new bubble.
  // Edit lookup uses appMessageId so it works regardless of whether the original
  // row is sender-side (eventId == app id) or receiver-side (appMessageId column).
  const editMarker = isEditMessage(msg.tags);
  if(editMarker) {
    const store = getMessageStore();
    let original: StoredMessage | null = null;
    try {
      original = await store.getByAppMessageId(editMarker.originalAppMessageId);
    } catch{
      original = null;
    }
    if(!original) {
      ctx.log.warn('[ChatAPI] edit dropped — original not found:', editMarker.originalAppMessageId);
      return {action: 'skipped', reason: 'edit_original_missing'};
    }
    if(original.senderPubkey !== msg.from) {
      ctx.log.warn('[ChatAPI] edit dropped — sender pubkey mismatch:', msg.from.slice(0, 8) + '...');
      return {action: 'skipped', reason: 'edit_author_mismatch'};
    }

    // Parse the new content from the rumor body (full JSON envelope, same as send)
    const parsed = parseMessageContent(msg.content);
    const newContent = parsed.content;
    const editedAt = msg.timestamp;

    // Idempotency: if we already applied a same-or-newer edit, no-op
    if(original.content === newContent && (original.editedAt || 0) >= editedAt) {
      return {action: 'skipped', reason: 'edit_already_applied'};
    }

    try {
      await store.saveMessage({
        ...original,
        content: newContent,
        editedAt
      });
    } catch(err) {
      ctx.log.warn('[ChatAPI] edit store update failed:', err);
    }

    if(ctx.onEdit) {
      ctx.onEdit({
        originalAppMessageId: editMarker.originalAppMessageId,
        newContent,
        editedAt,
        senderPubkey: msg.from
      });
    }

    return {action: 'edited', originalAppMessageId: editMarker.originalAppMessageId};
  }

  // 2. (Blocked and deleted senders were already dropped by the 0a gate.)
  const requestStore = getMessageRequestStore();

  // 2b. Sender gate (sender-gate.ts): only contacts, my own devices and this
  // PC's local phantoms may open or continue a 1:1 chat, or create a group
  // with me. A stranger is dropped HERE — before the tombstone gate, mapping
  // persistence, storage, render or notification — so spam never reaches the
  // chat list. Messages into a group I already hold are not gated here:
  // GroupAPI's membership gate covers those, and other group controls need a
  // live group record to do anything.
  if(msg.from !== ctx.ownId && opensChatWithMe(msg) && !isLocalPhantom(msg.from)) {
    // Fail OPEN on a lookup error: losing a real contact's message is worse
    // than letting one stray message through.
    const known = await requestStore.isKnownContact(msg.from).catch(() => true);
    if(!known) {
      if(!contactsSettled() && holdUntilContactsSettled(msg, ctx.replay)) {
        return {action: 'held', reason: 'unknown_sender_until_contacts_settled'};
      }
      ctx.log('[ChatAPI] dropping message from non-contact:', msg.from.slice(0, 8) + '...');
      return {action: 'skipped', reason: 'not_a_contact'};
    }
  }

  // 3. Group message routing
  try {
    const rumorLike = {
      id: msg.id,
      kind: msg.rumorKind || 14,
      content: msg.content,
      pubkey: msg.from,
      created_at: msg.timestamp,
      tags: msg.tags || []
    };

    if(isControlEvent(rumorLike)) {
      try {
        const {getGroupAPI} = await import('./group-api');
        getGroupAPI().handleControlMessage(rumorLike, msg.from);
      } catch{
        // GroupAPI not initialized
      }
      return {action: 'routed_control'};
    }

    const groupId = getGroupIdFromRumor(rumorLike);
    if(groupId) {
      try {
        const {getGroupAPI} = await import('./group-api');
        getGroupAPI().handleIncomingGroupMessage(groupId, rumorLike, msg.from);
      } catch{
        // GroupAPI not initialized
      }
      return {action: 'routed_group', groupId};
    }
  } catch{
    // Routing check failed — continue with 1:1 handling
  }

  // 4. Self-echo handling (multi-device)
  if(msg.from === ctx.ownId) {
    return handleSelfEcho(msg, ctx);
  }

  // Set by the tombstone gate below when a strictly-newer message revives a
  // previously deleted conversation — the peer mapping may be re-created.
  let revivedTombstone = false;

  // 4b. Tombstone gate — suppress relay replays of a deleted conversation.
  // Relays re-deliver kind-1059 gift-wraps (24h TTL) on every reconnect; without
  // this a message from a chat/contact the user just deleted re-creates the
  // dialog (the "delete boomerang"). Timestamp-gated: a strictly-newer message
  // (after the deletion watermark) is allowed through and revives the
  // conversation, matching Signal-style delete semantics. Dropping here — before
  // auto-add, history.push and the onMessage dispatch — also keeps the deleted
  // peer out of the contacts list and stops a replay from re-incrementing
  // unread counters. The store-level gate in saveMessage is the backstop.
  try {
    const store = getMessageStore();
    const conversationId = store.getConversationId(ctx.ownId, msg.from);
    const deletedAt = await store.getTombstone(conversationId);
    if(await store.isTombstoned(conversationId, msg.id, msg.timestamp)) {
      return {action: 'skipped', reason: 'tombstoned'};
    }
    // Strictly-newer message on a tombstoned conversation = Signal-style
    // revive. Tell the mapping persistence below it's allowed to re-create
    // the (previously deleted) peer mapping for this revived conversation.
    revivedTombstone = deletedAt > 0;
  } catch(err) {
    ctx.log.warn('[ChatAPI] tombstone gate check failed:', err);
  }

  // 5. Persist the pubkey↔peerId mapping for EVERY inbound sender.
  // The Virtual MTProto send path resolves the recipient strictly from the
  // IndexedDB reverse-mapping (getPubkey). If a peer was only ever *received*
  // from — never explicitly added as a contact — the mapping never reached
  // IndexedDB, so sending silently dropped at the `!peerPubkey` guard with
  // "VMT returned no phantomchatMid" (receiving still worked because the
  // pubkey comes straight off the inbound event). Previously this ran only
  // inside the auto-add branch below, so known senders skipped persistence.
  // storePeerMapping is idempotent (IDB put + cache set), so persisting on
  // every inbound message is safe and cheap. Since the sender gate (2b) only
  // lets contacts and local phantoms this far, this never turns a stranger
  // into a contact any more.
  if(msg.from !== ctx.ownId) {
    try {
      const {PhantomChatBridge} = await import('./phantomchat-bridge');
      const bridge = PhantomChatBridge.getInstance();
      const peerId = await bridge.mapPubkeyToPeerId(msg.from);
      await bridge.storePeerMapping(msg.from, peerId, undefined, {allowTombstoned: revivedTombstone});
    } catch(err) {
      ctx.log.warn('[ChatAPI] failed to persist peer mapping:', err);
    }
  }

  // 7. Parse content
  const parsed = parseMessageContent(msg.content);
  let msgType: ChatMessageType = (parsed.type || 'text') as ChatMessageType;
  const fileMetadata = extractFileMetadata(parsed, msg.rumorKind);
  if(fileMetadata) msgType = 'file';

  // #498: a paused turn's gate-control text must never render as a chat
  // message — it names the internal gate endpoints and, in groups, would
  // broadcast them to every member. Swap the whole-payload envelope for a
  // neutral placeholder; anything merely quoting it passes untouched.
  // Review follow-up: a file message's caption is a bubble text too, so the
  // match runs on the rendered text regardless of message type — never guard
  // it behind !fileMetadata (the caption was the one unstripped surface).
  let bubbleContent = fileMetadata ? (fileMetadata.caption || '') : parsed.content;
  const gateKind = matchGateEnvelope(bubbleContent);
  if(gateKind) bubbleContent = resolveGatePlaceholder(gateKind);
  // Review follow-up #2: the live media renderer reads the caption off
  // fileMetadata directly, so the placeholder must land there too — otherwise
  // the raw envelope survives on the metadata object while content is clean.
  const cleanFileMetadata = (gateKind && fileMetadata) ?
    {...fileMetadata, caption: bubbleContent} :
    fileMetadata;

  const chatMessage: ChatMessage = {
    id: parsed.id || msg.id,
    from: msg.from,
    to: ctx.ownId,
    type: msgType,
    // #11: for a file message the rendered bubble text is the caption (render
    // reads row.content as `text`) — never the fileContent JSON. Caption-less
    // files store ''. Plain text keeps parsed.content.
    content: bubbleContent,
    timestamp: msg.timestamp,
    // Sub-second ordering signal off the wire. Attached here so every
    // downstream mid writer (the row save below, and PhantomChatSync's
    // authoritative save) reads ONE source and computes an identical mid.
    msSlot: getMsSlotFromTags(msg.tags),
    status: 'delivered',
    relayEventId: msg.id,
    fileMetadata: cleanFileMetadata
  };

  // 8. Dedup check
  if(isDuplicate(ctx.history, msg, chatMessage.id)) {
    if(ctx.offlineQueue) ctx.offlineQueue.acknowledge(chatMessage.id);
    return {action: 'duplicate', id: chatMessage.id};
  }

  // 7b. Persistent-store dedup — relays replay kind 1059 events (24h TTL) on
  // every reconnect. `ctx.history` is empty on fresh boot so the in-memory
  // check above doesn't catch replays, which would otherwise re-dispatch
  // phantomchat_new_message and re-increment the unread counter for already-read
  // messages. Look up the rumor id in the persistent store before proceeding.
  try {
    const store = getMessageStore();
    // Fast path: an eventId already persisted THIS session is a relay replay —
    // skip the IDB read entirely (this is the hot path under a reply burst). A
    // miss falls back to the authoritative IDB lookup for cold cross-session
    // replays; getByEventId records its hits, so the next replay is a fast hit.
    // N.B. `existing` is boolean | StoredMessage | null — only its truthiness is
    // used (hasSeenEventId true ⇒ replay; else the row, or null when genuinely new).
    const existing = store.hasSeenEventId?.(msg.id) || (await store.getByEventId(msg.id));
    if(existing) {
      if(ctx.offlineQueue) ctx.offlineQueue.acknowledge(chatMessage.id);
      ctx.history.push(chatMessage);
      return {action: 'duplicate', id: chatMessage.id};
    }
  } catch(err) {
    ctx.log.warn('[ChatAPI] persistent dedup lookup failed:', err);
  }

  // 9. Acknowledge, add to history, persist
  if(ctx.offlineQueue) ctx.offlineQueue.acknowledge(chatMessage.id);
  ctx.history.push(chatMessage);

  try {
    const store = getMessageStore();
    const conversationId = store.getConversationId(ctx.ownId, msg.from);
    // Compute mid/twebPeerId eagerly so the FIRST IDB row for an incoming
    // message carries them. Otherwise PhantomChatSync.onIncomingMessage races
    // with this save: if our fire-and-forget put lands AFTER PhantomChatSync's
    // awaited put, the merge preserves existing.mid via message-store.ts:139,
    // but the mirror vs. IDB invariant sees a window where the mirror has
    // a mid that IDB hasn't persisted yet. Closing FIND-e49755c1 requires
    // every write on either side of the race to contain mid+twebPeerId.
    let resolvedMid: number | undefined;
    let resolvedPeerId: number | undefined;
    try {
      const {PhantomChatBridge} = await import('./phantomchat-bridge');
      const bridge = PhantomChatBridge.getInstance();
      resolvedPeerId = await bridge.mapPubkeyToPeerId(msg.from);
      resolvedMid = await bridge.mapEventIdToMid(msg.id, Math.floor(msg.timestamp), chatMessage.msSlot);
    } catch(e: any) {
      ctx.log.warn('[ChatAPI] incoming save: mid/peerId compute failed:', e?.message);
    }
    // Identity-triple contract: the FIRST IDB write for an incoming message
    // MUST carry mid+twebPeerId. Bridge failures would land a partial row and
    // leak into the mirror as a ghost mid via VMT read fallbacks — the exact
    // FIND-e49755c1 shape. If the bridge compute fails we skip the save
    // entirely and let PhantomChatSync.onIncomingMessage land the authoritative
    // row (it has the same inputs and a retry path).
    if(resolvedMid === undefined || resolvedPeerId === undefined) {
      ctx.log.warn('[ChatAPI] incoming save: skipping partial row (bridge resolve failed)', {eventId: msg.id});
    } else {
      // Resolve NIP-10 reply marker to the local mid of the original message,
      // if present in the rumor tags. Receiver-side resolution (sender did the
      // same on its own row in chat-api.ts).
      let replyToMid: number | undefined;
      const replyMarker = isReplyMessage(msg.tags);
      if(replyMarker) {
        try {
          const original = await store.getByEventId(replyMarker.replyToEventId);
          if(original) replyToMid = original.mid;
        } catch(e: any) {
          ctx.log.warn('[ChatAPI] reply_to mid resolve failed:', e?.message);
        }
      }
      const row: StoredMessage = {
        eventId: msg.id,
        appMessageId: chatMessage.id,
        conversationId,
        senderPubkey: msg.from,
        content: chatMessage.content,
        type: msgType === 'text' ? 'text' : 'file',
        timestamp: msg.timestamp,
        deliveryState: 'delivered',
        mid: resolvedMid,
        twebPeerId: resolvedPeerId,
        isOutgoing: false,
        // Persist the ms slot so anything that re-derives this row's mid later
        // (device-sync pull, mirror rebuild) reproduces the SAME mid.
        ...(chatMessage.msSlot !== undefined ? {msSlot: chatMessage.msSlot} : {}),
        ...(replyToMid !== undefined ? {replyToMid} : {}),
        fileMetadata: fileMetadata ? {
          url: fileMetadata.url,
          sha256: fileMetadata.sha256,
          mimeType: fileMetadata.mimeType,
          size: fileMetadata.size,
          width: fileMetadata.width,
          height: fileMetadata.height,
          keyHex: fileMetadata.keyHex,
          ivHex: fileMetadata.ivHex,
          duration: fileMetadata.duration,
          waveform: fileMetadata.waveform,
          // Persist the authoritative media class so reload classifies voice /
          // image / video without re-guessing from mime+duration.
          mediaType: fileMetadata.mediaType,
          ...(fileMetadata.servers?.length ? {servers: fileMetadata.servers} : {})
        } : undefined
      };
      // AWAIT the put — durability ordering, not style. The relay pool holds
      // lastSeenTimestamp until this handler completes; fire-and-forget here
      // meant the watermark claimed delivery of a row a PWA close could still
      // drop (bubble rendered from memory, put never committed, and every
      // replay path keys off the watermark → the message was gone for good).
      try {
        await store.saveMessage(row);
      } catch(err) {
        ctx.log.warn('[ChatAPI] failed to save incoming message:', err);
      }
    }
  } catch(err) {
    ctx.log.warn('[ChatAPI] message store error:', err);
  }

  // 10. Send delivery receipt
  if(ctx.deliveryTracker && msg.from !== ctx.ownId) {
    ctx.deliveryTracker.sendDeliveryReceipt(chatMessage.id, msg.from).catch((err) => {
      ctx.log.warn('[ChatAPI] delivery receipt failed:', err);
    });
  }

  // 11. Notify callback
  if(ctx.onMessage) {
    ctx.onMessage(chatMessage);
  }

  return {action: 'received', message: chatMessage};
}

/** Handle self-echo (own message returning from relay) */
async function handleSelfEcho(
  msg: DecryptedMessage,
  ctx: ReceiveContext
): Promise<ReceiveResult> {
  // Bug #3 (FIND-4e18d35d): same-device dedup is done by rumor id (msg.id,
  // 64-hex) because sender rows are now keyed by rumorId too. Cross-device
  // saves also use rumorId so all stores converge on the same key. The parsed
  // chat-XXX-N id survives as `appMessageId` on the stored row.
  const echoId = msg.id;
  let appMessageId: string | undefined;
  try {
    const parsed = JSON.parse(msg.content);
    if(parsed.id) appMessageId = parsed.id;
  } catch{ /* not JSON */ }

  const store = getMessageStore();
  const existing = await store.getByEventId(echoId);
  if(existing) {
    return {action: 'echo_skipped', id: echoId};
  }

  // Cross-device: not in our store — save as outgoing
  const pTag = msg.tags?.find((t) => t[0] === 'p');
  const peerPubkey = pTag?.[1] || '';
  if(!peerPubkey) {
    return {action: 'skipped', reason: 'own echo no recipient'};
  }

  const conversationId = store.getConversationId(ctx.ownId, peerPubkey);
  const parsed = parseMessageContent(msg.content);
  // Self-echo carries the same wire payload as a normal incoming message, so it
  // must run the SAME file-metadata reconstruction — otherwise voice notes /
  // images echoed back to our own devices render their raw metadata JSON as
  // text (FIND: "Unknown file" + JSON bubble). Mirror the incoming path:
  // extract fileMetadata, switch type to 'file', and use the caption (not the
  // JSON) as the bubble text.
  let echoType: ChatMessageType = (parsed.type || 'text') as ChatMessageType;
  const echoFileMetadata = extractFileMetadata(parsed, msg.rumorKind);
  if(echoFileMetadata) echoType = 'file';
  const echoContent = echoFileMetadata ? (echoFileMetadata.caption || '') : parsed.content;

  // Identity-triple contract: cross-device self-echo writes MUST carry
  // mid+twebPeerId or they become ghost-mid sources downstream.
  let resolvedMid: number | undefined;
  let resolvedPeerId: number | undefined;
  // Our own message arriving on a SIBLING device: this device never saw the
  // original send instant, so the wire `ms` tag is its only sub-second signal.
  const echoMsSlot = getMsSlotFromTags(msg.tags);
  try {
    const {PhantomChatBridge} = await import('./phantomchat-bridge');
    const bridge = PhantomChatBridge.getInstance();
    resolvedPeerId = await bridge.mapPubkeyToPeerId(peerPubkey);
    resolvedMid = await bridge.mapEventIdToMid(echoId, Math.floor(msg.timestamp), echoMsSlot);
  } catch(e: any) {
    ctx.log.warn('[ChatAPI] self-echo: bridge resolve failed', e?.message);
  }

  if(resolvedMid === undefined || resolvedPeerId === undefined) {
    ctx.log.warn('[ChatAPI] self-echo: skipping partial save (bridge resolve failed)', {echoId});
    return {action: 'skipped', reason: 'self_echo_bridge_failed'};
  }

  await store.saveMessage({
    eventId: echoId,
    conversationId,
    senderPubkey: ctx.ownId,
    content: echoContent,
    type: echoType === 'text' ? 'text' : 'file',
    timestamp: msg.timestamp,
    deliveryState: 'sent',
    mid: resolvedMid,
    twebPeerId: resolvedPeerId,
    isOutgoing: true,
    appMessageId,
    ...(echoMsSlot !== undefined ? {msSlot: echoMsSlot} : {}),
    fileMetadata: echoFileMetadata ? {
      url: echoFileMetadata.url,
      sha256: echoFileMetadata.sha256,
      mimeType: echoFileMetadata.mimeType,
      size: echoFileMetadata.size,
      width: echoFileMetadata.width,
      height: echoFileMetadata.height,
      keyHex: echoFileMetadata.keyHex,
      ivHex: echoFileMetadata.ivHex,
      duration: echoFileMetadata.duration,
      waveform: echoFileMetadata.waveform,
      // Persist the authoritative media class so reload classifies it as voice
      // without re-guessing from mime+duration.
      mediaType: echoFileMetadata.mediaType,
      ...(echoFileMetadata.servers?.length ? {servers: echoFileMetadata.servers} : {})
    } : undefined
  });

  if(ctx.onMessage) {
    ctx.onMessage({
      id: echoId,
      from: ctx.ownId,
      to: peerPubkey,
      type: echoType,
      content: echoContent,
      timestamp: msg.timestamp,
      status: 'sent',
      relayEventId: msg.id,
      isOutgoing: true,
      fileMetadata: echoFileMetadata
    } as any);
  }

  return {action: 'echo_saved', id: echoId};
}
