# Operating a single group

Use a trusted, always-on Linux machine with a persistent local filesystem that supports SQLite locks and Unix sockets. Keep the clock synchronized. The supported setup uses Node 24.14+ in the 24.x line, rootful Docker Engine and the Compose plugin. The containers run as your unprivileged host UID and GID to access private bind mounts. Rootless Docker and user namespace remapping require a different ID mapping and are unsupported. Development and verification used Node 24.20.0 and Compose 5.8 on Linux. Use a non-root account. Docker access is privileged.

## Verify the host

```sh
npm run verify:compose
```

This builds the images and runs the offline demo. It checks that direct connections fail inside the core, adapter, viewer and demo gate, checks key and database mounts, verifies a denied URL in the audit and repeats an import across a restart. It restarts **only the demo**. No QR code, real messages or model credentials are needed. The demo keeps running until `npm run demo:stop`. The build needs network access.

## Prepare a live deployment

1. Read [security and privacy](../SECURITY.md) and the [unofficial adapter notes](../packages/whatsapp/README.md). Obtain the group's agreement. Use a dedicated account in a small test group without disappearing messages.
2. Run `npm run setup:live`. It creates private `.env.live`, `data/live/` and `secrets/live/` with the current user's UID and GID. Running setup again creates missing files without replacing existing values. Protect these directories and the host's disk. Do not copy the demo database into live storage.
3. Edit `.env.live` locally. Set `GROUP_ID` to the exact numeric WhatsApp group JID, such as `123456789@g.us` or `123456-789@g.us`. Obtain it from a trusted administrator or an existing trusted integration. A display name or an invitation link is insufficient. The adapter does not enumerate other chats. A state directory is permanently scoped to one group.
4. Review [model selection](models.md). Put each required API key alone on one line in the existing `secrets/live/openai` or `secrets/live/anthropic` file using a private editor. Leave unused files empty. Do not store provider credentials in environment variables or shell history. Keep the generated service and member secrets intact.
5. Check the settings below. Shell environment variables take precedence over Compose env files. In particular, unset any conflicting `MODE`, `GROUP_ID`, `RUN_AS`, `GATE_NETWORK` or `COMPOSE_PROFILES`. Keep `MODE=live`, the generated `RUN_AS` and `GATE_NETWORK=bridge` for live operation.

| Setting                               | Generated live default   | Effect                                                                                                                                                                      |
| ------------------------------------- | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VIEWER_PORT`                         | `4664`                   | Loopback HTTP. The demo uses 4663.                                                                                                                                          |
| `VIEWER_SERVE_ORIGIN`                 | blank                    | Accept one exact private Tailscale Serve HTTPS origin in addition to loopback.                                                                                              |
| `AUDIT_DAYS`                          | `30`                     | Completion-based retention between 1 and 3650 days. Does not expire source messages.                                                                                        |
| `SMART_PROVIDER` and `QUICK_PROVIDER` | `openai`                 | Each can independently be `openai` or `anthropic`.                                                                                                                          |
| `SMART_MODEL` and `QUICK_MODEL`       | `latest`                 | Local reviewed presets or an explicit ID for the chosen provider.                                                                                                           |
| `EMBEDDING_MODEL`                     | `text-embedding-3-small` | OpenAI. Set `off` to keep full-text search alone. Existing vectors are only used with a matching model and dimension. There is no automatic re-embedding on a model change. |
| `TRANSCRIPTION_MODEL`                 | `gpt-transcribe`         | OpenAI. With `off`, voice notes are unavailable and sampled video still uses frames. Native video includes the original audio.                                              |
| `READ_PAGES`                          | `true`                   | Fetch eligible links and allow page reads through the gate. Shared URLs can trigger requests even without a tag.                                                            |
| `WEB_SEARCH`                          | `false`                  | Allow a model to request one search per answer attempt using reduced terms from the question.                                                                               |
| `FETCH_IMPORTED_LINKS`                | `false`                  | Allow page reads for imports and historical deliveries. It does not reschedule work for previously imported messages.                                                       |

To use just Anthropic, set both providers to `anthropic` and turn both OpenAI-only operations off. Use provider-side spending limits. In particular, a large import can generate one embedding per message, a smart consolidation every 20 originals and optional reads for every approved link. Disconnects or crashes can repeat billed calls.

## Start, pair and verify

Start the gate, core and viewer first. Check the resolved model IDs. Startup checks for required keys. A healthy process does not establish model entitlement or successful WhatsApp delivery.

```sh
docker compose --env-file .env.live config --quiet
docker compose --env-file .env.live up --build -d --wait gate core viewer
docker compose --env-file .env.live logs --tail 10 gate
```

Pair once in a private, unrecorded interactive terminal. Do not share the QR code or a screenshot. The pairing container has Docker logging disabled.

```sh
docker compose --env-file .env.live run --rm --build --no-deps pair
```

On the phone, use **Linked devices** to scan the QR. Wait for **WhatsApp paired. Credentials saved.** Stop the pairing container with Ctrl+C before starting the normal adapter. Pairing can receive and store messages from the configured group as historical events. Start only the `whatsapp` profile for normal use. The `tools` profile contains one-off commands.

```sh
docker compose --env-file .env.live --profile whatsapp up --build -d --wait
docker compose --env-file .env.live --profile whatsapp ps
```

Use the [live viewer](http://127.0.0.1:4664/) on the server. From a second consenting test participant, verify the following before regular use.

1. Post a synthetic Friday proposal followed by a Monday confirmation. Ordinary conversation, a plain-text name, a reply without a mention and a forwarded tag should stay silent.
2. Use WhatsApp's actual mention picker to tag the linked account and ask for the date. Check for one reply, its quote target, confirmation time and source snippet. Verify one trace in the viewer and the expected models. The linked account's own messages never qualify.
3. Send a short test voice note, image, PDF and video. Check that a tagged question can use them or reports pending or failed work. The WhatsApp download cap is 32 MiB. Images are capped at 20 MiB, PDFs at 24 MiB. Audio and sampled video cover up to 30 minutes. Native video has a separate 24 MiB cap. Confirm both paths with the intended provider configuration before relying on them.
4. Edit and delete the confirmation and ask again. Verify stale content stops appearing in retrieval. Try `@agent remember this: prefer short answers` using a genuine mention. The request must be direct, unforwarded and text-only. Review `data/live/core/notes/instructions.md`.
5. With consent, send a unique synthetic test marker in a different chat. Check there is no group reply, media request or marker in application data or logs. Use only synthetic markers in reports.

The runtime checks the age of live tags and spends a reply handle at most once within ten minutes. It cannot guarantee delivery. A late tag, a tag edited or revoked before dispatch, an ambiguous send or missing protocol metadata can produce silence. The adapter depends on the installed Baileys version. Live server behavior and device-specific delivery require this smoke test.

## Optional text history

Use the text-only export for the configured group. Exports do not reliably identify the originating group. The operator chooses the file. Keep it outside Git. Supply uncompressed UTF-8 text of at most 32 MiB on standard input. Start the core and gate first.

```sh
docker compose --env-file .env.live run --rm --build --no-deps -T import \
  --offset-minutes=0 < /private/path/chat.txt

# After checking counts, warnings, dates and possible overlaps
docker compose --env-file .env.live run --rm --no-deps -T import \
  --offset-minutes=0 --commit < /private/path/chat.txt
```

The first command previews without writes or provider requests. Set `--month-first` for month/day dates. Use an integer offset in minutes east of UTC from −720 to 840, such as `--offset-minutes=330`. It is fixed for the whole file. Check daylight-saving transitions and localized formats manually. The parser handles common Android and iOS formats, with English heuristics for system notices and missing media. Pasted chat-like lines can look like new messages. Names in an export cannot reliably be matched to live senders.

Reruns with identical text and date settings deduplicate by stable IDs. Similar text within one minute of a live original is flagged and skipped unless `--include-overlaps` is specified. Commits are incremental. After interruption rerun the same command. Historical tags cannot trigger replies or create standing instructions. Even with historical page reads disabled, committed messages can be embedded and summarized. An exact shared URL can be cited back to the group.

## Private viewer access

The default listener is published only on `127.0.0.1`. For remote use, [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve) can proxy an HTTPS port to that loopback address. Anyone allowed to reach this port by your tailnet policy can read the audit. Keep it off public Funnel routes.

For the demo, inspect `tailscale serve status` and choose an unused HTTPS port. In `.env.demo` set `VIEWER_SERVE_ORIGIN=https://machine.example.ts.net:4663`, substituting the exact machine DNS name and port. Omit the trailing slash and omit the port when using HTTPS on 443. Only that origin is accepted alongside loopback. The listener ignores forwarded host headers.

```sh
docker compose --env-file .env.demo up -d --build --wait --no-deps viewer
tailscale serve --bg --https=4663 http://127.0.0.1:4663
tailscale serve status
```

Verify the new port says **tailnet only** and open the printed HTTPS URL from a permitted device. The background route persists independently of the containers. To withdraw it, run `tailscale serve --https=4663 off`, clear `VIEWER_SERVE_ORIGIN` and recreate the viewer. Disable the route before reusing the local port. For live access, make a separate decision about the audience and use `.env.live` and the live port.

## Maintenance and recovery

- Check `docker compose --env-file .env.live --profile whatsapp ps` and view recent logs with `docker compose --env-file .env.live --profile whatsapp logs --tail 50`. Job failures include a trace, kind, attempt and safe reason. A trace groups operations for the same source event. The viewer shows blocked, failed and retried requests, plus encrypted connection metadata. It cannot show the contents of a WhatsApp tunnel.
- A terminal disconnect requires checking the phone's linked devices. Restart only after resolving it. If a re-link is needed, review [adapter recovery](../packages/whatsapp/README.md) first. Do not run pairing beside the active adapter. Do not delete a running service's database, lock or socket.
- The worker makes at most three attempts for retryable failures. Long outages can leave failed items. Answers flag pending or failed material on tagged, quoted and cited messages.
- If a source used by an answer or notebook update changes during processing, the worker can restart that job twice, after one and four seconds. These restarts can incur additional provider charges. After another change it discards the notebook update or asks the member to try again. Editing or deleting the tag itself cancels the reply.
- Markdown is regenerated from SQLite and manual edits can be overwritten.
- Stop cleanly before an offline backup or upgrade. Back up the private `data/live/core`, `data/live/gate`, `data/live/adapter` and `data/live/audit` directories together with `secrets/live` and `.env.live`. Protect the backup like a linked phone. Exclude `ipc`. A stale restore can roll back duplicate protection and reply-handle consumption. Review pending work before reconnecting.
- Stop and remove live containers with `docker compose --env-file .env.live --profile whatsapp down`. Bind-mounted data remains. For retirement, withdraw any Serve route, unlink the phone and revoke provider keys.

Monitor disk usage. Message history, derived text, URL grants and notes have no automatic expiration. A deleted chat message is excluded from future retrieval. This is not an erasure mechanism.
