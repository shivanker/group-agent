# Reuse a local GOWA session

The host receiver accepts signed webhooks for **one account and one group**, or one direct chat, from stock [GOWA v9.12.3](https://github.com/aldinokemal/go-whatsapp-web-multidevice/tree/v9.12.3). The personal relay can keep using the same linked device. No QR scan or `./agent pair` is needed. Use a fresh Group Agent deployment. Changing transport on an existing database can split sender identities and duplicate history.

## Start with local intake

Obtain agreement for local storage, including any shared history. Use a group without disappearing messages. `./agent unit` renders the [unit template](../../deploy/group-agent-gowa.service) for the checkout it runs from and the Node that runs it. It assumes Linux with systemd user namespaces, Node 24.14+ and GOWA's media under `~/whatsapp/data/gowa/statics/media`. Adjust the template and the [host entry point](../../src/runtime/gowa.ts) together if your layout differs. These steps set up the first instance, `live`. For another agent on the same account, see [several agents](../../docs/operations.md#several-agents-from-one-checkout).

```sh
cd ~/group-agent
npm ci --ignore-scripts
./agent setup
install -d -m 700 data/live/adapter/gowa
```

Keep the generated `MODE=live` and service secrets. Set the following in the private `.env.live`, replacing all example IDs. Use the bare account number JID without a device suffix. The optional linked identity (LID) is needed to recognize LID-only mentions. A direct chat requires it, because the person's deletions can name the chat by it. The device ID is the GOWA session name.

```dotenv
WHATSAPP_TRANSPORT=gowa
GROUP_ID=123456789@g.us
GOWA_MODE=intake
GOWA_DEVICE_ID=main
GOWA_SELF_JID=123456789@s.whatsapp.net
GOWA_SELF_LID=987654321@lid
GOWA_PORT=3010
GOWA_WEBHOOK_PORT=3012
READ_PAGES=false
```

Bind GOWA REST to loopback. The receiver reads one `APP_BASIC_AUTH=user:password` pair and a random `WHATSAPP_WEBHOOK_SECRET` of at least 24 characters from the file that `GOWA_ENV_FILE` names, by default `~/whatsapp/gowa.env` (mode 0600). The unit binds only that file. Keep unrelated secrets out of that file. The GOWA media directory at `~/whatsapp/data/gowa/statics/media` must exist. Start the receiver before adding the webhook.

```sh
install -d ~/.config/systemd/user
./agent unit > ~/.config/systemd/user/group-agent-gowa.service
systemctl --user daemon-reload
systemctl --user enable --now group-agent-gowa
loginctl enable-linger "$USER"
./agent status
```

For a host-networked GOWA container, append `http://127.0.0.1:3012/gowa/webhook` to the comma-separated `WHATSAPP_WEBHOOK` setting. Keep any existing personal relay first. Include `message,message.edited,message.revoked,message.deleted` in the event filter. Check that per-device overrides do not replace the global URLs. Back up GOWA's stopped storage and media before an upgrade. Recreate only the GOWA service after changing its environment. Recheck the paired device and personal relay.

Have a consenting member send a test text. `./agent status` reports the actual receiver mode and pending event count over its authenticated Unix socket. Verify the count increases. This checks intake even when the Group Agent containers are stopped. The receiver acknowledges accepted events after SQLite commits in `data/live/adapter/gowa/state.sqlite`. Intake creates no reply handles and makes no calls to GOWA, the gate, core or model providers. The existing WhatsApp client and personal relay operate independently.

## Enable processing separately

For replies with no background processing, set `DIRECT_TAGS_ONLY=true` before starting the core. This keeps ordinary group text searchable locally. Only a fresh direct mention from another member starts a reply. The provider can receive the question, its own attachments and group context used to answer it, including earlier messages. Quoting, including a reply to the agent's own message, forwarding and typing a name do not trigger a reply. This setting disables embeddings, automatic notes, web tools, processing of untagged media and manual retries of background jobs. It cancels existing queued background work at core startup, except media for pending replies.

**Enabling live delivery can send queued history to model providers**, including messages without a tag. Obtain agreement first. Configure provider keys and review the [live settings and smoke tests](../../docs/operations.md#prepare-a-live-deployment). Run `./agent doctor` and `./agent start` to start the gate, core and viewer. Doctor checks the full deployment and requires provider keys even if only intake is running.

Set `GOWA_MODE=live` and run `systemctl --user restart group-agent-gowa`. Confirm mode and queue drainage with `./agent status`. Only the latest queued revision of each message reaches the gate and core. Intake events stay historical. They cannot authorize replies or standing instructions. Keep `FETCH_IMPORTED_LINKS=false` to exclude historical page fetches. Verify direct and forwarded tags, quoted replies, edits, deletions and media with a consenting participant. Only a fresh direct tag, or a fresh reply to a message this adapter sent, can grant a single reply. The core asks the quick model before it answers such a reply. With `SCHEDULES=true` in `.env.live`, the adapter also posts [scheduled tasks](../../docs/operations.md#scheduled-tasks) to the group, each once and at most 30 an hour. With `TOOL_PERMIT_URL` set, it posts the outcomes of [API requests](../../docs/operations.md#api-requests) the same way, without the hourly limit. Restart the unit after changing either setting or `MAX_MEDIA_MB`. While the agent works on a reply, the adapter shows 👀 on the message through GOWA. It takes it off once the reply is sent, the question is edited or ten minutes have passed. Missing originals in GOWA can lead to an unquoted send. The adapter substitutes a full-width ＠ before digits to prevent unsolicited mentions, including inside links. The gate checks the resulting reply.

## Operations and limits

- `./agent stop` stops the containers. The receiver keeps queuing. Stop it separately with `systemctl --user stop group-agent-gowa` **before backup, restore or update**. Follow the [offline procedure](../../docs/operations.md), refresh host dependencies after code changes, reinstall the unit with `./agent unit` if its template, `GOWA_ENV_FILE` or the Node path changed, then start the receiver again. Restart it after changes to credentials or settings. Group Agent backups include the queue. Back up the separate GOWA session, credentials and media independently.
- GOWA sends to the configured URLs sequentially and retries briefly. A slow first receiver can delay the second. An outage beyond the retry window can lose messages, including deletions. The local queue covers core downtime only after receipt. WhatsApp's Send history and GOWA phone sync do not guarantee individual webhooks. There is no automatic backfill.
- The receiver checks the HMAC over raw bytes and discards unrelated events without logging their contents. It can see account-wide webhooks, the shared media directory and GOWA REST credentials. The unit restricts filesystem access. Network filtering in user units depends on the host. GOWA traffic bypasses the Group Agent network gate and its audit. Keep both HTTP ports local.
- Auto-download in GOWA affects the whole account. The adapter reads a single validated file up to `MAX_MEDIA_MB` (32 MiB by default) and verifies its SHA-256. A deletion invalidates handles but leaves GOWA files and historical revisions on disk. Plan retention separately.
- GOWA omits the target author on revokes. Signed in-group removals suppress the matching message even for admin deletions. The receiver cannot verify the remover's role. Edits require the original author. An edit with no replacement text clears the old text and media access.
- Behind a router (`GOWA_ENV_FILE` and `GOWA_PORT`), `CALLS`, `AGENT_REQUESTS` and `ANSWER_AGENTS` add voice calls and requests between agents. They are off by default. See [calls and other agents](../../docs/operations.md#calls-and-other-agents). The receiver then also serves `/voice` and `/a2a` on the webhook port, signed with the same secret, and drops any GOWA message whose ID starts with `voice-`, which marks a call's lines. `AGENT_REQUESTS=true` also lets it post outcomes, as `SCHEDULES` does.
- This integration uses the v9 webhook identity fields. Recheck the schema and test both consumers before upgrading across major versions.
