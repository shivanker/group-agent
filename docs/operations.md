# Operating a single group

Use a trusted, always-on Linux machine with a persistent local filesystem that supports SQLite locks and Unix sockets. Keep the clock synchronized. The supported setup uses Node 24.14+ in the 24.x line, rootful Docker Engine and the Compose plugin. The containers run as your unprivileged host UID and GID to access private bind mounts. Rootless Docker and user namespace remapping require a different ID mapping and are unsupported. Development and verification used Node 24.20.0 and Compose 5.8 on Linux. Use a non-root account. Docker access is privileged.

## Everyday commands

Run `./agent --help` from the checkout. The CLI uses Node's built-in modules and the local Docker socket at `/var/run/docker.sock`. It works without `npm ci`. Commands default to **live**. To administer the separate offline project, add `--demo`, for example `./agent --demo jobs`. Use `npm run demo` when you want to replay a synthetic conversation.

| Command                                   | Use                                                                                                                                                   |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `./agent status`                          | List the project's containers and health, including one-off tools.                                                                                    |
| `./agent doctor`                          | Check local configuration, file permissions, required keys and Docker. When running, also check health, viewer mode and operator access to the queue. |
| `./agent logs [SERVICE] [--tail 50] [-f]` | Read recent logs or follow them. Choose `core`, `gate`, `viewer` or live `baileys`.                                                                   |
| `./agent viewer`                          | Print the loopback URL and any configured Tailscale Serve origin. This leaves network exposure unchanged.                                             |
| `./agent jobs`                            | Count jobs for current messages. Failed rows include recognized error codes, never raw errors.                                                        |
| `./agent restart [SERVICE]`               | Recreate running services with current configuration and existing images.                                                                             |
| `./agent stop`                            | Remove this project's containers and network, keeping its storage.                                                                                    |
| `./agent start`                           | Start services and wait for health. Live includes the paired adapter. `--core-only` starts just the gate, core and viewer.                            |
| `./agent update`                          | Build the checked-out code, take an offline backup and resume the previously running services.                                                        |

The CLI fixes the project name, mode and network and uses settings from the selected file even if the shell exports conflicting values. Use a single checkout per machine. Do not run separate Compose commands against the same storage while the CLI is working. A per-mode lock serializes CLI changes.

## Verify the host

```sh
npm run verify:compose
```

This builds the images and runs the offline demo. It checks that direct connections fail inside the core, adapter, viewer and demo gate, checks key and database mounts, verifies a denied URL in the audit and repeats an import across a restart. It restarts **only the demo**. No QR code, real messages or model credentials are needed. The demo keeps running until `npm run demo:stop`. The build needs network access.

## Private playground

**Offline.** Run `npm run demo`, open [the local viewer](http://127.0.0.1:4663/) and select **Playground**. The [playground](http://127.0.0.1:4665/) has its own fixed synthetic history. Try an example or type a question. Choose **Quote message** for recent messages or a full-text search. Attach up to four images, GIFs, videos or voice notes, with a combined limit of 20 MiB. Select **Generate draft**, inspect citations, messages, tool calls and processed attachments, then change the model and retry. **Reset** clears the tab. The two demo models simulate a summary and a matching excerpt. They cannot understand arbitrary questions or interpret file contents. Offline drafts cost nothing and make no gate requests.

**Real models.** Only proceed after members authorize external processing, with provider keys and model roles configured as below. Use a private interactive terminal on the host. The CLI refuses running live containers and checks the service locks. The core and GOWA receiver hold exclusive SQLite locks. Plan for downtime and possible missed events when pausing a receiver. The command never stops or restarts a receiver itself. Choose the command for the configured data source.

- With a cleanly stopped core, `./agent playground --allow-providers` opens its existing group database read-only. It can use active messages, saved notes, derived text and matching embeddings. It does not process pending jobs or fetch missing attachments.
- In GOWA intake mode, use `./agent playground --allow-providers --intake` with the receiver stopped. This previews up to 500 recent current messages and captions from the local queue without acknowledging them. It excludes revoked and superseded versions, media bytes and account details. It uses a temporary text index without semantic search. Leave the mode set to intake. There is no history sync.

The foreground command starts only the preview gate, audit viewer and isolated playground. Open the loopback viewer or [the private playground](http://127.0.0.1:4666/). Enter the temporary key shown in the terminal. **Lock** clears the tab. Press Ctrl+C to end the session, or let it expire after 30 minutes. After a forced interruption, use `./agent stop` to remove remaining containers before normal startup. Preview uses separate image tags and requires Compose support for `!override` and `!reset`.

The checkbox authorizes **one draft**, including any retries the answer loop makes internally. The selected smart or quick role answers. File descriptions still use the configured quick role, with speech and embedding providers as configured. A provider can receive excerpts of recent messages, notes, quotes, matches, file contents and the question. Closing the page cannot recall a request already sent. The gate stores redacted request metadata under **Playground** in the audit viewer. Cost is unavailable because the gate does not report billing. Use provider-side spending limits.

Both modes use fixed snapshots. Later changes and deletions are invisible until a new session. Drafts bypass standing instruction writes, page reads, web search, delivery and final adapter checks. Treat them as previews. Real-model sessions accept only the exact local address. The offline demo has a separate [private Serve option](#private-viewer-access). For a private SSH connection, forward the viewer and corresponding playground port to the same loopback ports on your machine.

## Prepare a live deployment

These pairing instructions use the default Baileys transport. For an existing GOWA session, follow the [GOWA host adapter guide](../packages/gowa/README.md). Its local intake mode works before provider setup.

1. Read [security and privacy](../SECURITY.md) and the [unofficial adapter notes](../packages/baileys/README.md). Obtain the group's agreement. Use a dedicated account in a small test group without disappearing messages.
2. Run `./agent setup` (also available as `npm run setup:live`). It creates private `.env.live`, `data/live/` and `secrets/live/` with the current user's UID and GID. Running setup again creates missing files without replacing existing values. Protect these directories and the host's disk. Do not copy the demo database into live storage.
3. Edit `.env.live` locally. Set `GROUP_ID` to the exact numeric WhatsApp group JID, such as `123456789@g.us` or `123456-789@g.us`. Obtain it from a trusted administrator or an existing trusted integration. A display name or an invitation link is insufficient. The adapter does not enumerate other chats. A state directory is permanently scoped to one group.
4. Review [model selection](models.md). Put each required API key alone on one line in the existing `secrets/live/openai` or `secrets/live/anthropic` file using a private editor. Leave unused files empty. Do not store provider credentials in environment variables or shell history. Keep the generated service and member secrets intact.
5. Check the settings below. Keep `MODE=live`, the generated `RUN_AS` and `GATE_NETWORK=bridge`. Run `./agent doctor`. Resolve each reported issue before starting.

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
./agent start --core-only
./agent logs gate --tail 10
```

Pair once in a private, unrecorded interactive terminal. Do not share the QR code or a screenshot. The pairing container has Docker logging disabled.

```sh
./agent pair
```

On the phone, use **Linked devices** to scan the QR. Wait for **WhatsApp paired. Credentials saved.** Stop the pairing container with Ctrl+C before starting the normal adapter. Pairing can receive and store messages from the configured group as historical events. The CLI refuses pairing in demo mode, when a normal adapter container exists or when the terminal is redirected. To repeat the setup sequence, stop the project first.

```sh
./agent start
./agent status
./agent doctor
```

Use the [live viewer](http://127.0.0.1:4664/) on the server. From a second consenting test participant, verify the following before regular use.

1. Post a synthetic Friday proposal followed by a Monday confirmation. Ordinary conversation, a plain-text name, a reply without a mention and a forwarded tag should stay silent.
2. Use WhatsApp's actual mention picker to tag the linked account and ask for the date. Check for one reply, its quote target, confirmation time and source snippet. Verify one trace in the viewer and the expected models. The linked account's own messages never qualify.
3. Send a short test voice note, image, PDF and video. Check that a tagged question can use them or reports pending or failed work. The WhatsApp download cap is 32 MiB. Images are capped at 20 MiB, PDFs at 24 MiB. Audio and sampled video cover up to 30 minutes. Native video has a separate 24 MiB cap. Confirm both paths with the intended provider configuration before relying on them.
4. Edit and delete the confirmation and ask again. Verify stale content stops appearing in retrieval. Try `@agent remember this: prefer short answers` using a genuine mention. The request must be direct, unforwarded and text-only. Review `data/live/core/notes/instructions.md`.
5. With consent, send a unique synthetic test marker in a different chat. Check there is no group reply, media request or marker in application data or logs. Use only synthetic markers in reports.

The runtime checks the age of live tags and spends a reply handle at most once within ten minutes. It cannot guarantee delivery. A late tag, a tag edited or revoked before dispatch, an ambiguous send or missing protocol metadata can produce silence. The adapter depends on the installed Baileys version. Live server behavior and device-specific delivery require this smoke test.

## Optional text history

Use the text-only export for the configured group. Exports do not reliably identify the originating group. The operator chooses the file. Keep it outside Git. Supply uncompressed UTF-8 text of at most 32 MiB as a file or on standard input. Start the core and gate first. Relative paths are resolved from the directory where you ran the command.

```sh
./agent import /private/path/chat.txt --offset-minutes=0

# After checking counts, warnings, dates and possible overlaps
./agent import --offset-minutes=0 --commit < /private/path/chat.txt
```

The first command previews without writes or provider requests. Set `--month-first` for month/day dates. Use an integer offset in minutes east of UTC from −720 to 840, such as `--offset-minutes=330`. The default is zero (UTC). It is fixed for the whole file. Check daylight-saving transitions and localized formats manually. The parser handles common Android and iOS formats, with English heuristics for system notices and missing media. Pasted chat-like lines can look like new messages. Names in an export cannot reliably be matched to live senders.

Reruns with identical text and date settings deduplicate by stable IDs. Similar text within one minute of a live original is flagged and skipped unless `--include-overlaps` is specified. Commits are incremental. After interruption rerun the same command. Historical tags cannot trigger replies or create standing instructions. Even with historical page reads disabled, committed messages can be embedded and summarized. An exact shared URL can be cited back to the group.

## Private viewer access

The default listener is published only on `127.0.0.1`. For remote use, [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve) can proxy an HTTPS port to that loopback address. Anyone allowed to reach this port by your tailnet policy can read the audit. Keep it off public Funnel routes.

For the demo, inspect `tailscale serve status` and choose an unused HTTPS port. In `.env.demo` set `VIEWER_SERVE_ORIGIN=https://machine.example.ts.net:4663`, substituting the exact machine DNS name and port. Omit the trailing slash and omit the port when using HTTPS on 443. Only that origin is accepted alongside loopback. The listener ignores forwarded host headers.

To also serve the **offline playground**, reserve HTTPS port 4665 on the same machine. Set `DEMO_PLAYGROUND_SERVE=true` in `.env.demo` alongside the viewer origin, rerun `npm run demo`, then run `tailscale serve --bg --https=4665 http://127.0.0.1:4665`. Anyone your tailnet policy admits on that port can submit synthetic drafts and upload files. The viewer links to the playground and back over HTTPS. To withdraw the route, run `tailscale serve --https=4665 off`, disable the setting and rerun the demo. Never publish the private model port.

```sh
./agent --demo restart viewer
tailscale serve --bg --https=4663 http://127.0.0.1:4663
tailscale serve status
```

Verify the new port says **tailnet only** and open the printed HTTPS URL from a permitted device. The background route persists independently of the containers. To withdraw it, run `tailscale serve --https=4663 off`, clear `VIEWER_SERVE_ORIGIN` and recreate the viewer. Disable the route before reusing the local port. For live access, make a separate decision about the audience and use `.env.live` and the live port.

## Inspect and retry jobs

The running core serves aggregate counts and retries through its local socket. Only the host and core have the operator key. A changed group setting will fail authentication against a core still serving the old group.

```sh
./agent jobs
./agent logs core --tail 50
./agent retry-failed --kind attachment
./agent retry-failed --kind attachment --commit
```

Fix the cause first. The last command gives currently eligible failures a fresh attempt budget. Omit `--kind` to include all eligible background work. The kinds are `attachment`, `links`, `embed` and `consolidate`. **A commit can generate provider charges.** Eligible counts can change between preview and commit. A successful new extract can refresh an existing embedding. Failed embeddings need their own retry. Replies, cancelled jobs, replaced revisions, deleted messages and work excluded by the running configuration are ineligible. The CLI also skips malformed or oversized media, unsupported non-audio formats and expired handles. Send a new supported file for those cases. Restart services to apply changed settings before retrying.

Job failures log a trace, kind, attempt and safe reason. Use the trace in the viewer to find related requests. The worker makes up to three attempts for retryable failures. Changes to a source used in a reply or notebook update can trigger two more attempts, after one and four seconds. Another change discards the notebook update or prompts the member to try again. Editing or deleting the tag itself cancels the reply.

## Backup and restore

Use a maintenance window. Messages received during downtime may arrive as history, so missed tags may stay silent. Close pairing and import tools before stopping the project.

```sh
./agent stop
./agent backup
./agent start
```

For GOWA, stop the host receiver separately before backup, restore or update. Start it again after maintenance. The GOWA session, credentials and media live outside this backup.

The CLI prints a new directory under `private/backups/`. To choose a different disk, use `./agent backup /mnt/protected/group-copy` with an existing parent and a new destination. Within the checkout, use only the Git-ignored `private/` tree. A backup contains the mode's environment file, secrets, linked account, core memory, gate and audit data, including SQLite sidecars. Socket directories are excluded. Files are copied privately and verified against SHA-256 hashes. Keep an encrypted off-host copy. **Anyone who can read a backup can access account credentials and chat history.**

```sh
# Check the copy and group before scheduling downtime.
./agent restore /mnt/protected/group-copy
./agent stop
./agent restore /mnt/protected/group-copy --commit
./agent doctor
```

Use a trusted backup from the same mode. Checksums detect corruption, but someone who can change the manifest can also change the files. Keep directory permissions at 0700 and files at 0600, owned by the operator. Restore also works before setup on a new machine. After transfer, check `RUN_AS`, the viewer port and `VIEWER_SERVE_ORIGIN` in the restored settings.

The CLI stages and verifies the copy before swapping it into place. On live restores it checks the group recorded in the core, gate and adapter databases. A missing or blank group setting cannot authorize replacing an existing live deployment. It prints where it retained the previous state under `private/previous-*` and **leaves services stopped**. Keep or dispose of that directory as carefully as a backup. A stale copy can roll back consumed reply handles, duplicate protection and pending work. Never use the same linked session on two hosts. Review the age of the backup and the risk of repeated work before reconnecting. Even `start --core-only` resumes background processing and can incur charges.

## Updates and recovery

- The live adapter service and Compose profile changed from `whatsapp` to `baileys`. If you run the old service, use `./agent stop` from the old checkout before upgrading. Then run `./agent update` and `./agent start` with the new code. The session stays in `data/live/adapter/whatsapp/state.sqlite`. No re-pairing is needed for the rename.
- To upgrade an older checkout for the first time, run `./agent setup` to add the operator key and preserve existing files, then `./agent doctor` and `./agent update`. Use `--demo` throughout for the demo. Check that existing keys are intact before setup. It cannot reconstruct a lost member key. If an old running core rejects the new operator key during this first check, update the images and run doctor again.
- For subsequent updates, check out the desired revision yourself. `./agent update` builds local sources before downtime. It leaves the current deployment running if the build fails. After the build it checks storage permissions and space, stops running services, makes a verified private backup, and brings back the same set, including the adapter only if previously running. A stopped deployment stays stopped. If backup or startup fails, check status and logs before taking further action. Keep space for the images and another full copy of the data.
- If a restore fails during the swap, the CLI attempts to undo each move. A crash or failed rollback can leave `private/restore-live` or `private/restore-demo`. Keep services stopped. The marker lists the staging and previous directories. Preserve these and the current files. Restore a known complete backup in a fresh checkout. Never bypass the marker to start a partially replaced deployment.
- For a terminal disconnect, check the phone's linked devices and review [adapter recovery](../packages/baileys/README.md) before re-linking. Do not delete a running service's database, lock or socket. For retirement, withdraw any Serve route, unlink the phone and revoke provider keys.
- Monitor disk usage and remove unneeded private backups deliberately. Message history, derived text, URL grants and notes have no automatic expiration. Deletions exclude messages from future retrieval but preserve revisions. Markdown notes are regenerated from SQLite and manual edits can be overwritten.
