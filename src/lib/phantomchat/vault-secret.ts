/**
 * Send a secret to a phantom's vault without leaving it in the chat.
 *
 * The user types `/secret NAME value` in a direct chat. The Worker's sendText
 * takes it off BEFORE Markdown parsing (so `_` or `*` in a token survive),
 * keeps only the placeholder `[secret NAME for the vault]` as the message
 * text, and passes the pair to VMT as the `phantomchat_vault_secret` param.
 * VirtualMTProtoServer.sendMessage then sends a `vault-secret` envelope, and
 * this device stores and shows only the placeholder. The value never lands in
 * the message store, the Worker storage, the mirrors or the offline queue.
 *
 * Wire shape (the normal NIP-17 JSON envelope):
 *   {id, from, to, type: 'vault-secret', content: '{"name":"NAME","value":"…"}', timestamp}
 *
 * Phantombot stores the value in the persona vault and replies with the name
 * only (phantombot invariant 98). An older phantombot drops the envelope, so
 * the secret never becomes a turn there either.
 *
 * No self copy: the send publishes the recipient gift-wrap only
 * (`noSelfCopy`), so the user's other devices never receive the value. An
 * older app there would store and show an unknown envelope as text. Those
 * devices see nothing for this send. A device that still reads such an
 * envelope (a push, or a copy from an earlier build) shows only the
 * placeholder (`vaultSecretPlaceholderForWire`).
 */

export const VAULT_SECRET_TYPE = 'vault-secret';

const COMMAND = /^\/secret(?:@\S+)?\s+(\S+)\s+([\s\S]*\S)\s*$/i;

/**
 * Parse a full `/secret NAME value` line. Returns null for anything else,
 * including a command with no value (that text carries no secret, so it is
 * sent as an ordinary message and the phantom answers with its usage line).
 */
export function parseSecretCommand(text: string): {name: string; value: string} | null {
  if(typeof text !== 'string') return null;
  const match = COMMAND.exec(text.replace(/^\s+/, ''));
  if(!match) return null;
  return {name: match[1], value: match[2]};
}

/** Read the Worker's `phantomchat_vault_secret` send param. Null when absent or malformed. */
export function readVaultSecretParam(param: unknown): {name: string; value: string} | null {
  if(!param || typeof param !== 'object') return null;
  const {name, value} = param as {name?: unknown; value?: unknown};
  if(typeof name !== 'string' || typeof value !== 'string' || !name || !value) return null;
  return {name, value};
}

function safeName(name: string): string {
  return String(name ?? '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 64) || 'value';
}

/**
 * What the bubble and the message store hold instead of the value. It paints
 * before the publish, so it must not claim the phantom has the secret: the
 * phantom's own "Saved NAME" reply says that.
 */
export function vaultSecretPlaceholder(name: string): string {
  return `[secret ${safeName(name)} for the vault]`;
}

/** Shown when no relay took the secret. It is not queued, so the user must send it again. */
export function vaultSecretNotSentText(name: string): string {
  return `Secret ${safeName(name)} was not sent. Check your connection and send it again.`;
}

/** The envelope `content` for a secret. */
export function vaultSecretContent(name: string, value: string): string {
  return JSON.stringify({name, value});
}

/** The secret name inside a `vault-secret` envelope's content, or '' when unreadable. */
export function vaultSecretName(content: unknown): string {
  try {
    const parsed = typeof content === 'string' ? JSON.parse(content) : content;
    return typeof parsed?.name === 'string' ? parsed.name : '';
  } catch{
    return '';
  }
}

/**
 * If `raw` (a rumor's content) is a `vault-secret` envelope, return the
 * placeholder text to show for it. Otherwise null.
 */
export function vaultSecretPlaceholderForWire(raw: string): string | null {
  if(typeof raw !== 'string' || raw.indexOf(VAULT_SECRET_TYPE) === -1) return null;
  try {
    const parsed = JSON.parse(raw);
    if(parsed?.type !== VAULT_SECRET_TYPE) return null;
    return vaultSecretPlaceholder(vaultSecretName(parsed.content));
  } catch{
    return null;
  }
}
