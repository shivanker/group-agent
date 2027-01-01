# Optional Baileys adapter

This is an unofficial linked-device integration using Baileys 7.2.3. It has no
affiliation with WhatsApp or Meta. The protocol can change, and use can put
the account at risk of suspension. Prefer a dedicated test account and a
consenting group. Anyone with access to this process or its credentials must
be trusted with the **whole account**, including unrelated chats.

## Operation

The host starts `startBaileys` from [src/index.ts](src/index.ts) in an isolated
process. Supply one numeric group JID (for example `123456789@g.us` or
`123456-789@g.us`), a private persistent `dataDir`, an absolute Unix
`gateSocket`, its private `gateToken`, the authenticated core delivery callback
and a boolean `pairing`. The function returns after setup. Baileys connects and
reconnects in the background. An optional boolean `schedules` also offers
`post`, which sends a message that answers no tag to the group once per trace, with at most 30 scheduled ones an hour. The host owns RPC authentication, URL approval,
network isolation and shutdown via `close()`.

1. For first use, set `pairing` to true in a private foreground terminal.
   Disable terminal recording and log collection for this run. Treat the QR
   as a login secret. Scan it from **Linked devices** on the phone.
2. Wait for **WhatsApp paired. Credentials saved. You can stop the pairing
   container now.** This appears after the authenticated restart. Stop the
   foreground instance before starting the normal service.
3. Run with `pairing` false and the same group and storage. Without credentials
   the adapter fails before connecting. To retire a device, unlink it on the
   phone. If pairing again from scratch, use fresh storage. Starting fresh
   loses pending events, handles and duplicate protection.

Keep `<dataDir>/whatsapp/state.sqlite` private. The directory name stays
unchanged so existing Baileys sessions and backups continue to work. The adapter takes an exclusive
SQLite lock and restricts the directory to mode 0700 and database to 0600.
The database is **not encrypted**. Protect the volume and backups, and keep
them out of source control. It contains account and Signal keys, group message
secrets, participant addresses and aliases, media references, revision markers
and pending deliveries. A different group cannot reopen it. Run only one
instance per deployment.

## Scope and delivery

- Reject unrelated JIDs in Baileys and check the group again before projecting
  events. Ignore calls, statuses, view-once content and history sync. Baileys
  still handles account control frames and may hold mappings in memory. The
  key store drops app-state snapshots, privacy tokens, device lists and bulk
  phone-to-LID mappings. Disabling history sync can reduce availability of
  initial mappings and cause session or decryption failures.
- Pass only supported group text, captions, structured mentions, IDs, timestamps
  and opaque capabilities to the core. Sender and mention IDs can contain phone
  numbers. Quotes contribute at most an in-group stanza ID. Originals and edits
  marked ephemeral, expiring, timed after reading or view-once are skipped.
  Avoid groups with disappearing messages since this depends on the metadata
  WhatsApp delivers.
  Offline appends and phone recovery messages are marked as history and stay
  silent. There is no subscription to bulk history events. Messages received
  during pairing, more than ten minutes old, or more than a minute ahead of
  the host clock are treated as history. The adapter checks the time again
  before each outbox delivery. Expired messages keep their event IDs and
  arrive as history without reply handles, so the core skips replies and
  leaves link fetching off by default.
- Learn phone and linked ID pairs only from the participant and alternate
  participant on accepted group messages. Keep the first known sender ID
  (prefer a linked ID when both arrive together) and use it for later sender
  and mention IDs. Quotes use the original participant address. Conflicting
  pairs are rejected. A later original can join two previously separate
  addresses for future events. Earlier events keep their original IDs.
- Apply protocol edits only when the stored original author matches the editor
  and any named target participant. This skips edits received before the original
  and edits to older database rows with no saved author. Admin revokes can name
  the original author as target while a different participant sends the action.
  A compatible pair on a revoke can identify the target for that deletion
  alone. It cannot establish an alias for edits.
  The adapter relies on WhatsApp to enforce admin privileges.
- Baileys 7.2.3 can merge a secondary update into a buffered message and
  discard the target chat, status flags and origin. The adapter wraps the
  socket's event emitter to capture the original upsert before that merge.
  A phone recovery stays historical even if the request ID is empty or missing
  from the phone response. For eligible placeholders the adapter caches only
  a request marker so the phone's chat and expiry fields survive. A recovery
  with insufficient group or author metadata may therefore be skipped.
  The adapter ignores standalone updates and authenticates encrypted edits
  directly with the Baileys helper and local group secrets. An edit cannot
  supply its own alias for parent lookup. Missing secrets prevent decryption.
  On a graceful shutdown the adapter flushes buffered events, waits for
  encrypted edits and flushes the Baileys secret store before closing SQLite.
  A crash or storage failure can still lose pending events and secrets.
  Baileys can normalize addon keys before the adapter sees them.
- Commit each accepted revision and its capabilities with an outbox entry.
  Failed deliveries retry in order with exponential backoff from one second
  to one minute. The callback must resolve only after durable core acceptance
  and deduplicate by event ID. A lost acknowledgement or shutdown can replay
  the same event. An unavailable core can grow the queue. After acknowledgement,
  the adapter removes the payload and keeps handle hashes and revision state.
  This guarantee begins at the local SQLite commit. It cannot recover a frame
  WhatsApp or Baileys failed to deliver.
- Only an incoming live message with no forwarding marker gets a reply handle,
  and only when it carries explicit self-mention metadata or quotes a reply this
  adapter sent. Both device-qualified phone JIDs and linked IDs (LIDs) are
  recognized. The adapter keeps the ID of each reply it sends and queues that
  reply for the core as the account's own message, because Baileys does not
  echo it. The core decides whether a quoting message gets an answer. `reply(handle, text)` uses only the stored
  group and message key, with an empty quote body and link previews disabled.
  On reconnect the adapter waits for pending notifications before using reply
  or media handles. It also checks for buffered events and encrypted edits.
  If the account is still catching up, the worker can retry the operation.
  The handle is consumed **before** sending. A crash or ambiguous network
  result can lose the reply. Retrying cannot submit it again. This is an
  at-most-once submission policy, with no guarantee of recipient delivery.
- A live tag shows 👀 from its delivery to the core until its reply was submitted,
  the tag was edited or ten minutes have passed. `react(handle, on)` does the same
  for an untagged reply, or takes 👀 off early. Leftovers are cleared after a
  reconnect and once a minute. A failed reaction never affects a reply.
- `media(handle)` retrieves audio, image, PDF or video bytes on demand, including
  instant video notes (`ptvMessage`). `maxMediaBytes` limits a **decrypted
  attachment**, with a 90-second request timeout, even when a downstream
  processor supports more. No partial
  plaintext is returned before Baileys finishes authentication. Expired or
  unsupported media paths can fail. Accepted edits and deletions invalidate
  old media and unused reply handles immediately.

## Network boundary and tests

Run with direct egress and DNS disabled. The WebSocket agent permits only
`web.whatsapp.com:443`. Explicit media downloads pin the WhatsApp direct path
to `mmg.whatsapp.net:443`. Both use authenticated HTTP CONNECT over the gate
socket and verify the destination TLS certificate. Automatic account-wide
blob downloads are blocked. Regional CDN redirects to other hosts fail closed.
The gate sees tunnel destinations, lifetimes and byte counts. TLS hides the
individual WebSocket frames and media URLs.

Run `node --test 'packages/baileys/test/*.test.ts'` from the repository root
on Node 24. Tests use synthetic messages, temporary storage, injected transports
and a local Unix gate. They require no account. Recheck the proxy hooks and
event shapes before upgrading Baileys. Actual pairing, live group delivery and
device-specific behavior still need a dedicated-account smoke test.
