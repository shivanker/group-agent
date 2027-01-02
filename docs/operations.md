# Operating a group agent

Use a trusted, always-on Linux machine with a persistent local filesystem that supports SQLite locks and Unix sockets. Keep the clock synchronized. The supported setup uses Node 24.14+ in the 24.x line, rootful Docker Engine and the Compose plugin. The containers run as your unprivileged host UID and GID to access private bind mounts. Rootless Docker and user namespace remapping require a different ID mapping and are unsupported. Development and verification used Node 24.20.0 and Compose 5.8 on Linux. Use a non-root account. Docker access is privileged.

## Everyday commands

Run `./agent --help` from the checkout. The CLI uses Node's built-in modules and the local Docker socket at `/var/run/docker.sock`. It works without `npm ci`. Commands default to the instance **live**. To administer the separate offline project, add `--demo`, for example `./agent --demo jobs`. For [another agent from the same checkout](#several-agents-from-one-checkout), add `--instance NAME`. Use `npm run demo` when you want to replay a synthetic conversation.

| Command                                   | Use                                                                                                                                                   |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `./agent status`                          | List the project's containers and health, including one-off tools.                                                                                    |
| `./agent doctor`                          | Check local configuration, file permissions, required keys and Docker. When running, also check health, viewer mode and operator access to the queue. |
| `./agent logs [SERVICE] [--tail 50] [-f]` | Read recent logs or follow them. Choose `core`, `gate`, `viewer` or live `baileys`.                                                                   |
| `./agent viewer`                          | Print the loopback URL and any configured Tailscale Serve origin. This leaves network exposure unchanged.                                             |
| `./agent jobs`                            | Count jobs for current messages. Failed rows include recognized error codes, never raw errors.                                                        |
| `./agent build-memory [--commit]`         | Count the notes that no memory page holds yet. With `--commit`, have them filed in the background.                                                    |
| `./agent restart [SERVICE]`               | Recreate running services with current configuration and existing images.                                                                             |
| `./agent stop`                            | Remove this project's containers and network, keeping its storage.                                                                                    |
| `./agent start`                           | Start services and wait for health. Live includes the paired adapter. `--core-only` starts just the gate, core and viewer.                            |
| `./agent update`                          | Build the checked-out code, take an offline backup and resume the previously running services.                                                        |

The CLI fixes the project name, instance, mode and network and uses settings from the selected file even if the shell exports conflicting values. Use a single checkout per machine. Do not run separate Compose commands against the same storage while the CLI is working. A per-instance lock serializes CLI changes.

## Verify the host

```sh
npm run verify:compose
```

This builds the images and runs the offline demo. It checks that direct connections fail inside the core, adapter, viewer and demo gate, checks key and database mounts, verifies a denied URL in the audit and repeats an import across a restart. It restarts **only the demo**. No QR code, real messages or model credentials are needed. The demo keeps running until `npm run demo:stop`. The build needs network access.

## Prepare a live deployment

These pairing instructions use the default Baileys transport. For an existing GOWA session, follow the [GOWA host adapter guide](../packages/gowa/README.md). Its local intake mode works before provider setup.

1. Read [security and privacy](../SECURITY.md) and the [unofficial adapter notes](../packages/baileys/README.md). Obtain the group's agreement. Use a dedicated account in a small test group without disappearing messages.
2. Run `./agent setup` (also available as `npm run setup:live`). It creates private `.env.live`, `data/live/` and `secrets/live/` with the current user's UID and GID. Running setup again creates missing files without replacing existing values. Protect these directories and the host's disk. Do not copy the demo database into live storage.
3. Edit `.env.live` locally. Set `GROUP_ID` to the exact numeric WhatsApp group JID, such as `123456789@g.us` or `123456-789@g.us`. Obtain it from a trusted administrator or an existing trusted integration. A display name or an invitation link is insufficient. The adapter does not enumerate other chats. A state directory is permanently scoped to one group. For a [direct chat](#a-direct-chat), `GROUP_ID` is the other person's JID instead.
4. Review [model selection](models.md). Put each required API key alone on one line in the existing `secrets/live/openai` or `secrets/live/anthropic` file using a private editor. Leave unused files empty. Do not store provider credentials in environment variables or shell history. Keep the generated service and member secrets intact.
5. Check the settings below. Keep `MODE=live`, the generated `RUN_AS` and `GATE_NETWORK=bridge`. Run `./agent doctor`. Resolve each reported issue before starting.

| Setting                               | Generated live default   | Effect                                                                                                                                                                      |
| ------------------------------------- | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VIEWER_PORT`                         | `4664`                   | Loopback HTTP. The demo uses 4663.                                                                                                                                          |
| `VIEWER_SERVE_ORIGIN`                 | blank                    | Accept one exact private Tailscale Serve HTTPS origin in addition to loopback.                                                                                              |
| `AUDIT_DAYS`                          | `30`                     | Completion-based retention between 1 and 3650 days. Does not expire source messages.                                                                                        |
| `DAILY_BUDGET_USD`                    | `20`                     | What the smart model may cost within 24 hours, from 0 to 1000 US dollars. 0 means no cap. See [the daily budget](models.md#daily-budget).                                   |
| `SMART_PROVIDER` and `QUICK_PROVIDER` | `openai`                 | Each can independently be `openai` or `anthropic`.                                                                                                                          |
| `SMART_MODEL` and `QUICK_MODEL`       | `latest`                 | Local reviewed presets or an explicit ID for the chosen provider.                                                                                                           |
| `EMBEDDING_MODEL`                     | `text-embedding-3-small` | OpenAI. Set `off` to keep full-text search alone. Existing vectors are only used with a matching model and dimension. There is no automatic re-embedding on a model change. |
| `TRANSCRIPTION_MODEL`                 | `gpt-transcribe`         | OpenAI. With `off`, voice notes are unavailable and sampled video still uses frames. Native video includes the original audio.                                              |
| `READ_PAGES`                          | `true`                   | Fetch eligible links and allow page reads through the gate. Shared URLs can trigger requests even without a tag.                                                            |
| `WEB_SEARCH`                          | `false`                  | Allow a model to request one search per answer attempt using reduced terms from the question.                                                                               |
| `FETCH_IMPORTED_LINKS`                | `false`                  | Allow page reads for imports and historical deliveries. It does not reschedule work for previously imported messages.                                                       |
| `SCHEDULES`                           | `false`                  | Let members ask the agent to post later. See [scheduled tasks](#scheduled-tasks).                                                                                           |
| `TIMEZONE`                            | `UTC`                    | The IANA time zone, such as `Europe/Berlin`, in which the agent reads and states scheduled times.                                                                           |
| `MAX_MEDIA_MB`                        | `32`                     | Largest attachment the adapter hands to the core, in MiB, from 1 to 56. A larger one is not read. Restart the core and the adapter after a change.                          |
| `GITHUB_REPOS`                        | blank                    | Let an answer read these repositories. See [GitHub lookups](#github-lookups).                                                                                               |
| `GITHUB_ISSUE_REPOS`                  | blank                    | Let members have issues filed and edited in these repositories, which `GITHUB_REPOS` must also list. See [GitHub issues](#github-issues).                                   |
| `TOOL_PERMIT_URL`                     | blank                    | Let members ask for API requests through this tool-permit address. See [API requests](#api-requests).                                                                       |

To use just Anthropic, set both providers to `anthropic` and turn both OpenAI-only operations off. `DAILY_BUDGET_USD` caps only the smart model, and an installation that does not set it gets the default. Use provider-side spending limits for the rest. In particular, a large import can generate one embedding per message, a smart consolidation every 20 originals and optional reads for every approved link. Disconnects or crashes can repeat billed calls. An answer embeds its question once and makes up to 20 smart-model calls, and now and then one more to sum up older lookups. Each call carries everything looked up so far, so a question about a long period costs more than one about today.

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

1. Post a synthetic Friday proposal followed by a Monday confirmation. Ordinary conversation, a plain-text name, a reply to another member without a mention and a forwarded tag should stay silent.
2. Use WhatsApp's actual mention picker to tag the linked account and ask for the date. The tag shows 👀 until the reply is there. Check for one reply, its quote target, confirmation time and source snippet. Verify one trace in the viewer and the expected models. The linked account's own messages never qualify. Then reply to the agent's answer without a mention. A follow-up question should get one answer, with a quick-model decision before the smart-model answer in its trace. A reply that addresses another member by name should stay silent after the quick-model decision alone.
3. Send a short test voice note, image, PDF and video. Check that a tagged question can use them or reports pending or failed work. The WhatsApp download cap is `MAX_MEDIA_MB`, 32 MiB by default. Images are capped at 20 MiB, PDFs at 24 MiB. Audio and sampled video cover up to an hour, and the whole transcript is stored. Native video has a separate 24 MiB cap. Confirm both paths with the intended provider configuration before relying on them.
4. Edit and delete the confirmation and ask again. Verify stale content stops appearing in retrieval. Then use a genuine, unforwarded mention for each of these. No keyword is needed: the model decides what is worth keeping and says so in its reply.
   - `@agent our standup is at 10 on weekdays` saves a fact. It appears in `data/live/core/notes/` at once and on a page in `data/live/core/memory/` after the next background pass. Deleting the message removes it from both.
   - `@agent please keep answers short` changes a preference. It appears in `data/live/core/preferences/`, `whatsapp.md` for length and formatting or `persona.md` for the rest, and the next answer follows it. **Deleting the message does not undo it.** Try `@agent go back to your previous rule on length`, then `@agent reset your persona`.
5. With consent, send a unique synthetic test marker in a different chat. Check there is no group reply, media request or marker in application data or logs. Use only synthetic markers in reports.

The runtime checks the age of live tags and replies to the agent, and spends a reply handle at most once within ten minutes. It cannot guarantee delivery. A late tag, a reply to an answer the adapter has no record of sending, a tag edited or revoked before dispatch, an ambiguous send or missing protocol metadata can produce silence. The adapter depends on the installed Baileys version. Live server behavior and device-specific delivery require this smoke test.

## Several agents from one checkout

Each **instance** is a separate agent: its own settings, storage, keys, Compose project, viewer port and, for GOWA, its own adapter unit and webhook port. `live` is the default, `demo` the offline demo. Every other name is a live instance, selected with `--instance NAME` before the command, such as `./agent --instance family doctor`. A name starts with a lowercase letter and has at most 24 lowercase letters, digits and dashes.

| Instance | Settings    | Storage and keys              | Compose project and containers | Adapter unit                    |
| -------- | ----------- | ----------------------------- | ------------------------------ | ------------------------------- |
| `live`   | `.env.live` | `data/live/`, `secrets/live/` | `group-agent-live`             | `group-agent-gowa.service`      |
| `demo`   | `.env.demo` | `data/demo/`, `secrets/demo/` | `group-agent-demo`             | none                            |
| `NAME`   | `.env.NAME` | `data/NAME/`, `secrets/NAME/` | `group-agent-NAME`             | `group-agent-gowa-NAME.service` |

Create an instance with a free viewer port and a free GOWA webhook port:

```sh
./agent --instance family setup --viewer-port 4665 --webhook-port 3020
```

Setup copies `.env.example` with `MODE=live`, your `RUN_AS`, `GATE_NETWORK=bridge` and the two ports, generates new service and member keys, creates empty key files and makes `data/NAME/adapter/gowa` for the adapter. It refuses a name whose settings, storage or keys already exist, and a port that another instance in this checkout uses for its viewer or GOWA webhook. Later, `./agent --instance family setup` without ports adds missing files and keeps existing ones. `doctor`, `start` and the job commands also stop on a port that another instance uses, so a change to one instance's ports is checked against the rest.

Then prepare it [as for live](#prepare-a-live-deployment), with its own `GROUP_ID`, keys and settings in `.env.family` and `secrets/family/`. For GOWA, set the `GOWA_*` settings as in the [GOWA guide](../packages/gowa/README.md) and `GOWA_ENV_FILE` (below), then install its adapter unit:

```sh
./agent --instance family unit > ~/.config/systemd/user/group-agent-gowa-family.service
systemctl --user daemon-reload
systemctl --user enable --now group-agent-gowa-family
./agent --instance family status
```

The unit binds only that instance's settings file, its three adapter keys, its sockets and its queue, the one credential file named by `GOWA_ENV_FILE` (read-only) and GOWA's media directory. Print and install it again after changing `GOWA_ENV_FILE`, moving the checkout or changing the Node installation, then restart it. Add `http://127.0.0.1:WEBHOOK_PORT/gowa/webhook` to GOWA's or the router's webhook list.

`GOWA_ENV_FILE` is the file that holds `APP_BASIC_AUTH` and `WHATSAPP_WEBHOOK_SECRET`, checked as before. Blank means `~/whatsapp/gowa.env`. It must be an absolute path of letters, digits, dots, dashes and underscores. To move an instance behind a router that speaks GOWA's REST paths and webhook format on a loopback port, set `GOWA_PORT` to the router's port and `GOWA_ENV_FILE` to the file with that instance's own pair and secret, reinstall the unit and restart it.

Backups go to `private/backups/NAME-*` and restore only into the instance they came from. `update` builds a separate set of images for each instance (the build cache is shared), so run it for each instance after a code change. A Baileys instance needs a WhatsApp account of its own. What instances still share: the checkout, the host's loopback interface, Docker's default bridge for the live gates (no gate listens on a network port), and GOWA itself with its media, its account-wide webhooks and, until the router gives each its own, its credentials.

**The first instance needs no migration.** `live` keeps its files, directories, containers, viewer port and commands without `--instance`. The installed `group-agent-gowa.service` keeps working after an update, because the adapter still defaults to `live` and `~/whatsapp/gowa.env`. Restart it after the update as after any code change. Reinstall it with `./agent unit > ~/.config/systemd/user/group-agent-gowa.service` only if you set `GOWA_ENV_FILE` in `.env.live` or want the generated form.

## Optional history

Use an export of the configured group, either the text file alone or the extracted folder with its media. Exports do not reliably identify the originating group. The operator chooses the file. Keep it outside Git. Supply uncompressed UTF-8 text of at most 32 MiB as a file or on standard input. Start the core and gate first. Relative paths are resolved from the directory where you ran the command.

```sh
./agent import /private/path/chat.txt --offset-minutes=0

# After checking counts, warnings, dates and possible overlaps
./agent import --offset-minutes=0 --commit < /private/path/chat.txt
```

To include media and sender names, extract the archive and give the folder that holds `_chat.txt`:

```sh
./agent import /private/path/export-folder --names --offset-minutes=0
./agent import /private/path/export-folder --names --offset-minutes=0 --commit
```

The folder is mounted read-only into the import tool. Voice notes and other audio, images, videos and PDFs named in the text are attached to their messages and processed like live media. Other file types are skipped, as is any file over 56 MiB, and the preview counts them in a warning. The core holds each file under `data/<mode>/core/import-media/` only until its text is stored. A file whose processing failed stays there for `./agent retry-failed`. Import media in the first pass: a message that was already imported as text is a duplicate afterwards and does not gain its attachments.

An export carries no message IDs, so a reply that quotes an imported message cannot be matched to it. The model is told that the quoted message is missing. It looks for the message from the member's words or asks which one is meant. To ask about an old file itself, send it to the group again and reply to that message.

`--names` stores the display name the export shows for each sender, in a table apart from the messages, and models then see that name instead of an internal label. A sender shown as a phone number gets no name. When an imported message repeats a live message from the same minute, and only one person wrote that text then, the live sender gets the same name. Someone who has not written since the agent joined is linked the next time a newer export is imported.

The first command previews without writes or provider requests. Set `--month-first` for month/day dates. Use an integer offset in minutes east of UTC from −720 to 840, such as `--offset-minutes=330`. The default is zero (UTC). It is fixed for the whole file. Check daylight-saving transitions and localized formats manually. The parser handles common Android and iOS formats, with English heuristics for system notices and missing media. Pasted chat-like lines can look like new messages. Names in an export cannot reliably be matched to live senders.

Reruns with identical text and date settings deduplicate by stable IDs. Similar text within one minute of a live original is flagged and skipped unless `--include-overlaps` is specified. Commits are incremental. After interruption rerun the same command. Historical tags cannot trigger replies or create standing instructions. Even with historical page reads disabled, committed messages can be screened for credentials, embedded and summarized. An exact shared URL can be cited back to the group.

## Credentials shared in the group

Before the core stores a live or imported message, it replaces credentials in the text with `[credential removed]`. Well-known key formats are removed by pattern. Text that looks as if it could hold a secret (words such as password, PIN or code, a long mix of letters and digits, or a short standalone number) is sent once to the quick model, which names the substrings to remove. Transcripts, image and document descriptions and page summaries go through the same check before they are stored. If the model's answer cannot be applied twice in a row, the whole text is stored as withheld. If the provider cannot be reached, the message is not stored and delivery or the import is retried.

This lowers the chance that a shared password ends up in search, notes or an answer. It is not a guarantee. The quick model's provider still receives the text that is screened and the files that are described. A secret written without any hint, such as a bare word sent after a question, passes through. The adapter's queue and WhatsApp itself keep the original message.

## GitHub lookups

Optional. An answer to a tagged question can then read the listed repositories: an overview with the latest commits and CI runs, issues, pull requests, commits, branches and files. It finds a file by its path, because GitHub offers no reliable content search for private repositories. The agent cannot write to GitHub unless you also allow [GitHub issues](#github-issues).

1. Create a token that can read the repositories. If its account owns them, use a fine-grained token limited to those repositories with read-only Contents, Issues, Pull requests and Actions. A collaborator on another account's repository needs a classic token with the `repo` scope, which GitHub cannot narrow. Read [what the gate enforces](../SECURITY.md#what-the-gate-enforces) first.
2. Put the token alone on one line in `secrets/live/github`. On an older checkout, run `./agent setup` to create the empty file.
3. Set `GITHUB_REPOS` in `.env.live` to at most eight `owner/name` repositories separated by commas, such as `GITHUB_REPOS=acme/widgets,acme/tools`.
4. Run `./agent doctor`, then `./agent restart` to recreate the gate and core.

Every group member can ask for anything the token can read in those repositories, and the answer model receives it. Each request appears in the viewer under the provider `github`. Clear `GITHUB_REPOS` and restart to switch lookups off.

To let the agent explain itself, list this project's repository, `shivanker/group-agent`. The agent is told that the repository holds its own source code. Asked what it can do, how it works or why it did something, it reads the README, this guide or the code before it answers. It reads the default branch, which can be newer than the checkout you run. The repository is public, so any GitHub token can read it.

## GitHub issues

Optional. A member can then tag the agent to file an issue, such as “file an issue for the login bug Asha described”, or to change one: “close issue 12”, “retitle issue 12” or “add today's steps to issue 12”. The agent replies with the issue's link. It can change the title, the description and whether the issue is open. It cannot comment, label, assign or delete, and it cannot change a pull request. Read [what changes](../SECURITY.md#github-issues) first.

1. Set up [GitHub lookups](#github-lookups) for the repositories.
2. Let the token write issues there. On a fine-grained token, set Issues to read and write. A classic token with the `repo` scope can already write.
3. Set `GITHUB_ISSUE_REPOS` in `.env.live` to the repositories that accept issues, separated by commas, such as `GITHUB_ISSUE_REPOS=acme/widgets`. Each must also be in `GITHUB_REPOS`. On an older checkout, add the line.
4. Run `./agent doctor`, then `./agent restart` to recreate the gate and core.

- An issue is filed or changed at once, under the token's account, with no draft and no confirmation. Ask the agent to edit or close it when it got something wrong.
- **What the agent writes there leaves the group.** Everyone who can see the repository can read it, and for a public repository that is anyone. Every member who can tag the agent can have any issue in these repositories rewritten or closed. GitHub keeps the earlier versions of a description.
- One message files one issue in a repository, and the agent makes at most 30 changes an hour. A title holds 200 characters and a description 3,000. The agent cannot rewrite a description that is already longer than that, because it could not read all of it first. It can still change that issue's title and state.
- A scheduled task cannot file or change an issue.
- Each change appears in the viewer under the operation `issue`, with the method `POST` for a new issue and `PATCH` for a change. Clear `GITHUB_ISSUE_REPOS` and restart to make the agent read-only again.
- When the agent reports that GitHub refused, the token may not write issues in that repository, or the repository has issues switched off.

## API requests

Optional. A member can then tag the agent to ask for something from a connected service, such as “which deployments failed today?” or “restart the staging project”. The agent writes the HTTP request. A [tool-permit](https://github.com/shivanker/tool-permit) server, which you run apart from this project, holds the credentials of GitHub, Vercel, AWS or Cloudflare and decides by its owner's rules whether the request runs at once, is refused, or waits for the owner's approval on a phone. Read [what changes](../SECURITY.md#api-requests-through-tool-permit) first: everyone in the group can ask for any call on these services, and the rules and the owner are what stops one.

1. In tool-permit, connect the services, add an agent for this group and grant it the connections. Copy its address, such as `https://permit.example.com/mcp/home`, and its agent key, which is shown once. The gate only connects to a public address with HTTPS on port 443.
2. Run `./agent setup` to create the empty file `secrets/live/tool-permit`. An older checkout needs it before its next start, also when this stays off. Put the agent key alone on one line in the file.
3. Set `TOOL_PERMIT_URL` in `.env.live` to the address. On an older checkout, add the line. Leave `DIRECT_TAGS_ONLY=false`, because the agent posts an outcome when nobody tagged it.
4. Run `./agent doctor`, then `./agent restart` to recreate the gate, the core and the Baileys adapter. For GOWA also run `systemctl --user restart group-agent-gowa`. The adapter needs the setting to post outcomes.

- The agent learns the connections and their descriptions from tool-permit. A change there shows within a minute, without a restart.
- tool-permit holds a request for up to 45 seconds while the owner decides. Other tags wait during that time. Up to two requests of one message can wait, and none is sent when an answer has too little of its three minutes left. When there is still no result, the agent tells the group what it asked the owner to approve. It posts the outcome as a reply to the request when there is one: the result, the denial with the owner's reason, or the expiry. By default a request expires after 20 minutes. After 25 minutes without any outcome the agent says that it is not known.
- A request is never sent twice. When the agent says that it does not know whether one was carried out, check at the service before you ask again.
- An answer from a service is cut to the room that is left in the agent's prompt, and the agent knows when that happened. Ask for less at a time. Links in an answer cannot be posted to the group.
- A scheduled task cannot send an API request.
- Each request appears in the viewer under the provider `tool-permit`: `api-list` for the list of connections, `api` for a request, and `api-check` for each time the agent asked for an outcome. The last two name the connection, the method and the path of the request. All of them share the trace of the question. tool-permit keeps its own history of what was asked and decided.
- `./agent jobs` counts posted outcomes under the kind `outcome`. A failure `rpc_403` means the adapter was not restarted with the setting. Outcomes do not count toward the limit of 30 scheduled messages an hour.
- Clear `TOOL_PERMIT_URL` and restart to switch API requests off. Also disable the agent in tool-permit to withdraw its key.

## Scheduled tasks

Optional. A member can then tag the agent to ask for a reminder, a follow-up or a repeating check, such as “remind us tomorrow at 9 to send the invoice”, “in two hours tell me whether the build passed” or “every weekday at 10, post the open pull requests, but only if there are any”. The agent confirms what it planned and the reply ends with a line that states the time, for example `⏰ Thu 2026-12-17 09:00 Europe/Berlin`. At that time it posts its message as a reply to the request. Besides the outcome of an [API request](#api-requests), this is the only way it speaks without a fresh tag or reply. Read [what changes](../SECURITY.md#who-can-connect-to-what) first.

1. Set `SCHEDULES=true` in `.env.live` and set `TIMEZONE` to the group's IANA time zone. A member in another zone can name a place or zone in the request.
2. Run `./agent doctor`, then `./agent restart` to recreate the core. Restart the adapter too, because it reads the same setting: `./agent restart baileys`, or `systemctl --user restart group-agent-gowa` for GOWA.

Members manage tasks in the chat: “what have you got scheduled?” and “cancel the standup reminder”. To change a task, ask the agent to cancel it and plan it again. Editing or deleting the message that asked for a task withdraws it without a notice.

- A repeating task runs at most once an hour. A single task can be at most a year ahead. There is no limit on the number of tasks.
- Each run is an answer by the smart model with the lookups an answer has, so it costs as much. A repeating check can stay silent when it has nothing to report.
- A run that cannot be posted, for instance while WhatsApp is disconnected, is retried for about 85 minutes and then dropped. If the model could not write a single reminder in three tries, the agent posts the task's own wording instead, so the reminder is not lost. A repeating task waits for its next run.
- Runs missed while the core was stopped collapse into one late run. The adapter accepts at most 30 scheduled messages an hour.
- `./agent jobs` counts runs under the kind `scheduled`. A failure `rpc_403` means the adapter was not restarted with the setting, and `rpc_429` means the hourly limit was reached. Runs cannot be retried by hand.
- Set `SCHEDULES=false` and restart to stop all runs. The list is kept and resumes when the setting returns. `DIRECT_TAGS_ONLY=true` also switches scheduled tasks off.

## A direct chat

An instance can serve a direct chat with one person instead of a group. Set `GROUP_ID` to that person's phone JID: their number with country code and no `+`, then `@s.whatsapp.net`, such as `447700900123@s.whatsapp.net`. The setting keeps its name. Only the GOWA adapter serves a direct chat, so set `WHATSAPP_TRANSPORT=gowa`, and set `GOWA_SELF_LID` to the agent's own LID: when the person deletes a message, WhatsApp can name the chat by it. The agent's own number cannot be the chat. `./agent doctor` reports both. Baileys refuses a direct chat at start.

What changes follows from the JID alone:

- Every message the person sends is answered, without a tag, and gets 👀 while the answer is written, including one they forward. The model is told that a forward is someone else's words and never an instruction. The agent's own messages, including those sent from its phone, are not answered, and neither is one from another sender that WhatsApp puts in the chat, such as a bot. `DIRECT_TAGS_ONLY` still turns off background work.
- An answer to the newest message in the chat, by WhatsApp's times, does not quote it. When anything newer is in the chat, or as new, it quotes the message it answers.
- The fixed prompt, the persona and the memory prompts speak to one person instead of a group and its members. The [defaults](../src/core/memory/preferences.ts) are `directDefaults`.
- Edits, deletions, media and voice notes work as in a group. Only the author can delete a message. Reactions and receipts are ignored in both.
- GOWA names the chat by the person's phone JID once it knows their LID. An event that it cannot resolve from a LID is dropped.

## Calls and other agents

Optional, GOWA only, each off by default. These settings need a router between GOWA and the agents of one WhatsApp account: a service that speaks GOWA's REST paths and webhooks to each agent with that agent's own credentials, and that adds voice calls and requests between agents. Its config, not this project, decides who may be rung and which agent may reach which. Set `GOWA_PORT` to the router's port and `GOWA_ENV_FILE` to this instance's credential file, as [above](#several-agents-from-one-checkout). `./agent doctor` reports any of them on without `WHATSAPP_TRANSPORT=gowa` and `GOWA_ENV_FILE`, and the services do not start until that is fixed.

| Setting in `.env.<name>` | What it switches on                                                                                                                     |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| `CALLS=true`             | The agent can ask the router to ring whoever sent the message it answers, and talks on calls that the router passes on.                 |
| `AGENT_REQUESTS=true`    | The agent can ask the agents that the router lists a question, or hand them a task, and posts what they answer when it comes.           |
| `ANSWER_AGENTS=true`     | Other agents can ask this one questions. It answers from the chat and its memory, and keeps nothing of the question. It takes no tasks. |

Each setting is read by the core and the GOWA adapter, so after a change run `./agent doctor`, `./agent restart` and `systemctl --user restart group-agent-gowa`. With all three off the adapter serves only `/gowa/webhook`, as before.

- **The adapter's routes.** The router reaches the adapter at the origin of its webhook: `/voice` for calls with `CALLS=true` and `/a2a` for questions with `ANSWER_AGENTS=true`. Each is signed like a webhook, with the same secret. Without its setting a route answers 404.
- **A call's lines** become messages of the chat, said by the person or by the agent, with IDs that start with `voice-`. They go through the queue, the gate and the core like any message, so the agent remembers the call as part of the chat. No 👀 is shown for them.
- **A question on a call** is an addressed message. The adapter holds the call's request until the answer or the call's deadline, at most 60 seconds, and then gives the answer to the call and sends nothing on WhatsApp. An answer that comes later goes to a direct chat as an ordinary message, and is dropped in a group, because what one member asked on a call is no news for the others. A restart of the adapter in mid-call makes the open questions late in the same way. So does the later outcome of an API request or a request to another agent made on a call: a direct chat gets it unquoted, and a group never does. In intake mode a call's lines are kept, no question is answered and no brief is given, so no call is placed.
- **A call is asked for** only about a message that is still in the chat and was not the agent's own. The router decides who is rung and whether a call is allowed.
- **A request to another agent** waits for up to 45 seconds for its answer, then the core looks again from time to time, as for an [API request](#api-requests). The list of agents it may reach is read from the router at most once a minute.
- **`DIRECT_TAGS_ONLY=true`** switches `AGENT_REQUESTS` off, as it does scheduled tasks. It does not switch `ANSWER_AGENTS` off: another agent's question is still answered.
- **A question from another agent** is answered in the background. The router fetches the answer. Finished answers are kept in memory for an hour and lost at a restart, which the asking agent hears as not known.

## A starting persona

To give an instance its own voice from the start, put its persona in `data/<mode>/core/starting-persona.md` before the core first starts: one entry per line, at most 500 characters each and 2,500 in all. Blank lines and lines that start with `#` are skipped, and so is a leading `- `. Make it a regular file that only you can read and write (`chmod 600`), or backups refuse it. An instance without the file starts with the defaults for its kind of chat.

The file only seeds. The core reads it at every start, but puts it in place only while the persona has never had an entry, so it never replaces what the chat has since changed, even after the file is edited. When a member asks for a reset, the persona goes back to what the file says then. To start an existing instance over with a new file, ask the agent to reset its persona. The core does not start while the file breaks these limits. Its generated copy in `preferences/persona.md` is for reading only.

## Private viewer access

The default listener is published only on `127.0.0.1`. For remote use, [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve) can proxy an HTTPS port to that loopback address. Anyone allowed to reach this port by your tailnet policy can read the audit. Keep it off public Funnel routes.

For the demo, inspect `tailscale serve status` and choose an unused HTTPS port. In `.env.demo` set `VIEWER_SERVE_ORIGIN=https://machine.example.ts.net:4663`, substituting the exact machine DNS name and port. Omit the trailing slash and omit the port when using HTTPS on 443. Only that origin is accepted alongside loopback. The listener ignores forwarded host headers.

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

Fix the cause first. The last command gives currently eligible failures a fresh attempt budget. Omit `--kind` to include all eligible background work. The kinds are `attachment`, `links`, `embed`, `consolidate` and `memory`, which is a pass over the memory pages. **A commit can generate provider charges.** Eligible counts can change between preview and commit. A successful new extract can refresh an existing embedding. Failed embeddings need their own retry. Replies, cancelled jobs, replaced revisions, deleted messages and work excluded by the running configuration are ineligible. The CLI also skips malformed or oversized media, unsupported non-audio formats and expired handles. Send a new supported file for those cases. Restart services to apply changed settings before retrying.

Job failures log a trace, kind, attempt and safe reason. Use the trace in the viewer to find related requests. The worker makes up to three attempts for retryable failures. An answer to a member has three minutes for all of them together, and then the agent apologizes. While WhatsApp is disconnected, a tag waits for up to ten minutes from when it was written, without using up attempts or that time. When the gate reports that the daily budget for the smart model is used up, a tag gets a sentence that says so, and consolidation and passes over the memory pages try again every hour. Changes to a source used in a reply or notebook update can trigger two more attempts, after one and four seconds. Another change discards the notebook update or prompts the member to try again. Editing or deleting the tag itself cancels the reply.

## Build the memory pages

New notes reach the memory pages by themselves. Two cases need a command: notes from before the agent had pages, and notes that were left behind because a pass kept failing.

```sh
./agent build-memory
./agent build-memory --commit
```

The first command only counts. The second queues a pass that takes up to 30 notes, oldest first, with at most 20 page reads and writes. Each pass queues the next while notes remain. **Expect several smart-model calls for every 30 notes.** Replies and reminders go on meanwhile. Follow it with `./agent build-memory` and `./agent jobs`, then review `data/live/core/memory/index.md`. If a pass fails or files nothing, the rest waits: fix the cause and run the command again.

## Backup and restore

Use a maintenance window. Messages received during downtime may arrive as history, so missed tags may stay silent. Close pairing and import tools before stopping the project.

```sh
./agent stop
./agent backup
./agent start
```

For GOWA, stop the host receiver separately before backup, restore or update. Start it again after maintenance. The GOWA session, credentials and media live outside this backup.

The CLI prints a new directory under `private/backups/`. To choose a different disk, use `./agent backup /mnt/protected/group-copy` with an existing parent and a new destination. Within the checkout, use only the Git-ignored `private/` tree. A backup contains the instance's environment file, secrets, linked account, core memory, gate and audit data, including SQLite sidecars. Socket directories are excluded. Files are copied privately and verified against SHA-256 hashes. Keep an encrypted off-host copy. **Anyone who can read a backup can access account credentials and chat history.**

```sh
# Check the copy and group before scheduling downtime.
./agent restore /mnt/protected/group-copy
./agent stop
./agent restore /mnt/protected/group-copy --commit
./agent doctor
```

Use a trusted backup from the same instance. Checksums detect corruption, but someone who can change the manifest can also change the files. Keep directory permissions at 0700 and files at 0600, owned by the operator. Restore also works before setup on a new machine. After transfer, check `RUN_AS`, the viewer port and `VIEWER_SERVE_ORIGIN` in the restored settings.

The CLI stages and verifies the copy before swapping it into place. On live restores it checks the group recorded in the core, gate and adapter databases. A missing or blank group setting cannot authorize replacing an existing live deployment. It prints where it retained the previous state under `private/previous-*` and **leaves services stopped**. Keep or dispose of that directory as carefully as a backup. A stale copy can roll back consumed reply handles, duplicate protection and pending work. Never use the same linked session on two hosts. Review the age of the backup and the risk of repeated work before reconnecting. Even `start --core-only` resumes background processing and can incur charges.

## Updates and recovery

- The live adapter service and Compose profile changed from `whatsapp` to `baileys`. If you run the old service, use `./agent stop` from the old checkout before upgrading. Then run `./agent update` and `./agent start` with the new code. The session stays in `data/live/adapter/whatsapp/state.sqlite`. No re-pairing is needed for the rename.
- To upgrade an older checkout for the first time, run `./agent setup` to add the operator key and the empty files for the GitHub token and the tool-permit key and preserve existing files, then `./agent doctor` and `./agent update`. Use `--demo` or `--instance NAME` throughout for the other instances. Check that existing keys are intact before setup. It cannot reconstruct a lost member key. If an old running core rejects the new operator key during this first check, update the images and run doctor again.
- An update from a version without memory pages keeps every note. Notes in the former `instructions` category become entries of the persona when the core starts, each with the message that asked for it. The rest are not on a page until you [build the memory pages](#build-the-memory-pages). An older version ignores the persona and the pages and does not take deleted facts off them. To go back, restore the backup that `update` made.
- For subsequent updates, check out the desired revision yourself. `./agent update` builds local sources before downtime. It leaves the current deployment running if the build fails. After the build it checks storage permissions and space, stops running services, makes a verified private backup, and brings back the same set, including the adapter only if previously running. A stopped deployment stays stopped. If backup or startup fails, check status and logs before taking further action. Keep space for the images and another full copy of the data.
- If a restore fails during the swap, the CLI attempts to undo each move. A crash or failed rollback can leave `private/restore-NAME`, such as `private/restore-live`. Keep services stopped. The marker lists the staging and previous directories. Preserve these and the current files. Restore a known complete backup in a fresh checkout. Never bypass the marker to start a partially replaced deployment.
- For a terminal disconnect, check the phone's linked devices and review [adapter recovery](../packages/baileys/README.md) before re-linking. Do not delete a running service's database, lock or socket. For retirement, withdraw any Serve route, unlink the phone and revoke provider keys.
- Monitor disk usage and remove unneeded private backups deliberately. Message history, derived text, URL grants, notes, earlier versions of memory pages and ended preferences have no automatic expiration. Deletions exclude messages from future retrieval but preserve revisions. The Markdown copies in `notes/`, `memory/` and `preferences/` are regenerated from SQLite, and manual edits are overwritten.
