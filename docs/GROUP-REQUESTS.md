# Phantom group requests

A phantom in a group can ask for three changes:

- **add a phantom** to a group (to pull in help for research or a review);
- **remove a phantom** from a group (including itself);
- **rename the session** it is in, once it knows what the session is about;
  or, when the principal asks it to, rename the session or group it is in.

The phantom never makes these changes itself. Membership and group info are
admin-only on every device (#505), and that rule does not change. The phantom
sends a request to its principal's app, and the app makes the change **as the
group's admin**, through the same `GroupAPI.addMember` / `removeMember` /
`updateGroupInfo` paths a tap in the UI uses. The other members see an ordinary
admin add, remove or rename. The newcomer also gets the usual targeted
`group_create` and history backfill.

The phantombot side is `phantombot group` and the `pbot_group` tool
(phantombot `src/channels/phantomchat/groupRequests.ts`).

## Rules

The app checks every request on the admin's own device
(`planGroupRequest` in `src/lib/phantomchat/group-requests.ts`):

| Check | Refused when |
|---|---|
| Group | It is not on this device, or this account is not its admin, or it is archived. |
| Requester | It is not a current member, or it is not an AI contact of this account (**Phantom** or **Provider**). |
| Add / remove | The target is not an AI contact (a person or a stranger). The target is the admin. |
| Rename | The group is not a session. A person chose the current title. The new title is empty. |
| Rename with `asked` | The new title is empty. (A group, or a session a person titled, is renamed.) |

A target can be a hex pubkey, an npub, or the contact's name (case-insensitive,
matched only against **Phantom** and **Provider** contacts; a name two contacts share matches
neither). Adding a member who is already in, or removing one who is already out,
answers `ok` and changes nothing.

A **Provider** contact (a persona of the engine bundled in the desktop app) has
its own npub and runs phantombot, so it is treated exactly like a Phantom
contact here: it may ask for changes and be added or removed.

### Human titles are never overwritten

`GroupRecord.autoName` holds the exact name an automatic rename last gave a
session: the first-prompt auto-name, or a phantom's rename. A phantom may rename
a session only while its name is `New session` or still equals `autoName`. When
a person renames it, the name stops matching and the title is locked. This
compares names rather than storing a "who renamed" flag, so it still holds when
the person renamed it on a build that does not know the field. A session named
before this field existed (non-default name, no `autoName`) counts as
human-titled.

The check is made twice: once by the policy, and again where the name is
written. `GroupStore.updateInfo` serializes writes per group and takes a
precondition evaluated on the record as it is at write time, so a phantom's
rename goes through only if the title is still the one the policy saw and still
automatic. A person who renames the session while a request is in flight keeps
their title, and the phantom is refused. The first-prompt auto-name uses the
same guard (it applies only while the title is still `New session`).

### Renames the principal asked for

When the principal asks the phantom to rename the conversation, the phantom
sends the rename with `"asked": true`. The app then renames a classic group too,
and a session a person titled. It writes the title the way a rename typed in
the UI is written, without `autoName` (`renameAsAsked`), so the new title is the
principal's: a later automatic rename is refused. The store still checks, at
write time, that the title is the one the policy saw. If someone renamed it while
the request was in flight, their title stays and the phantom is refused.

The app cannot see the conversation, so `asked` is the phantom's word. That is
the same trust a team group already gives its members, and the blast radius is a
title, which is visible to everyone in it and one tap to change back. Who may
ask is unchanged: a current member who is a Phantom contact, in a group this
account admins and has not archived.

## Wire

Both directions use NIP-17 rumors addressed to the other party only (no self
copy), tagged `["p", <recipient>]`, `["phantomchat-group-request", "1"]` and
`["control", "true"]`, with **no** `group` tag. The `control` tag makes older
clients drop them. The receive path (`chat-api-receive.ts`, step 0b2) removes them
before anything can render, on every client.

Phantom to app (`content` is JSON):

```json
{"type": "phantomchat-group-request", "t": "request", "requestId": "<[\\w-]{1,64}>",
 "groupId": "<hex>", "action": "add_member" | "remove_member" | "rename",
 "target": "<hex | npub | name>", "name": "<new title>", "asked": true}
```

App to phantom:

```json
{"type": "phantomchat-group-request", "t": "result", "requestId": "...",
 "status": "ok" | "refused" | "error", "message": "<why, in words>",
 "target": "<hex>", "members": ["<hex>", "..."], "name": "<title in place>"}
```

- A request dated more than **120 s** from the device clock (either way) is a
  relay replay. It is ignored without an answer.
- A `requestId` is acted on once per device (a bounded list in localStorage).
- Every one of the admin's online devices may act on a request. The operations
  are idempotent, so a second device adds nothing and answers `ok`. The phantom
  takes the first answer.
- If no device of the admin is online, nothing answers and the phantom times
  out.

## Trust on the phantom side

Phantombot reads a team group's roster only from what the principal signed. The
admin's `group_add_member` / `group_create` (full member list) and
`group_remove_member` controls are signed by the principal, so phantombot now
reads them too. A phantom added this way is trusted and can be @mentioned at
once, without waiting for the principal's next message.
