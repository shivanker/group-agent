# Group Agent

A self-hosted assistant for one WhatsApp group, or for a [direct chat](docs/operations.md#a-direct-chat) with one person. It keeps a searchable record of the conversation, reads shared material and answers **when directly tagged**. It can also answer a reply to one of its own messages, unless a quick model judges that the reply is meant for another member. If the operator enables it, members can ask for a reminder, a later follow-up or a repeating check, and the agent posts at the time they asked for. The operator can also let members have GitHub issues filed and edited, or ask for API requests to connected services that a separate server approves.

In a direct chat there is nobody else to address, so every message the person sends is answered, with no tag. The same code serves both: the kind of chat follows from its ID, and the agent then speaks to one person instead of a group. Direct chats need the GOWA adapter.

For example, a voice note proposes Friday. A revised schedule later confirms Monday. When someone tags the agent to ask when the release is, it can cite the confirmation and distinguish it from the earlier proposal. A plain name, a quoted tag, a reply to another member or an imported message stays silent.

**Use a consenting test group and a dedicated account for the first live run.** Both [Baileys](packages/baileys/README.md) and [GOWA](packages/gowa/README.md) are unofficial integrations unaffiliated with WhatsApp or Meta. Linking a device grants account-wide access and can put the account at risk. Live operation sends selected group content to external providers, even when nobody tags the agent.

## Try it without an account

Use a Linux host with Node 24.14+ in the 24.x line, npm, rootful Docker Engine and a recent Docker Compose plugin. Run as a non-root user with Docker access. The images target x86-64 and ARM64. The first build needs internet access to download dependencies.

```sh
npm run demo
```

The demo builds and starts the services, replays synthetic events and prints one cited Monday answer for a repeated tag. It exercises the actual queue, audio conversion, socket APIs, policy gate and viewer. The page, speech, embeddings and chat responses are fixtures. It requires no provider keys or WhatsApp login. The core, replay and demo gate have no external network.

Open the [request viewer](http://127.0.0.1:4663/) on the host. Select a row to follow a trace through its related attempts. To use the viewer remotely, see [private access](docs/operations.md#private-viewer-access). Running the demo again adds another synthetic conversation.

```sh
npm run verify:compose  # also checks isolation, denied requests, import and restart
npm run demo:stop       # stops the demo and preserves its private data
```

## Run it for a real group

Use [the operator guide](docs/operations.md) and read the [privacy and security boundaries](SECURITY.md) before connecting a group. The executable `./agent` works from a fresh checkout without installing npm dependencies.

The commands below use the default `WHATSAPP_TRANSPORT=baileys`. To use an existing GOWA v9.12.3 instance, follow the [host adapter guide](packages/gowa/README.md) for `WHATSAPP_TRANSPORT=gowa`. The default `GOWA_MODE=intake` queues events locally without delivering them to the core. `GOWA_MODE=live` delivers intake events as history and allows replies to new direct tags and to new replies to the agent.

```sh
./agent --help
./agent setup                 # creates private files, leaves services stopped
# Set the group and provider settings as described in the guide.
./agent doctor
./agent start --core-only     # gate, core and viewer
./agent pair                  # private terminal, stop after credentials are saved
./agent start                 # include the linked Baileys adapter
```

For daily use, try `./agent status`, `./agent logs core -f`, `./agent jobs` and `./agent viewer`. The CLI defaults to the instance **live**. Add `--demo` to operate the separate offline project, for example `./agent --demo status`. To run more agents from the same checkout, one per chat, each with its own settings, storage, keys, containers and ports, create them with `./agent --instance NAME setup --viewer-port N --webhook-port N` and operate them with `--instance NAME`. See [several agents](docs/operations.md#several-agents-from-one-checkout). Imports, failed-job retries and restores preview by default.

A single always-on Linux machine runs the linked-device connection, local workers and SQLite databases. There is no hosting subscription required by the software. **Live model, embedding and transcription calls can cost money.** By default the gate stops the smart model at an estimated [20 US dollars within 24 hours](docs/models.md#daily-budget). Select providers and limits deliberately, particularly before importing history.

## How it works

| Component                           | Responsibility                                                                                                                                                                                 | Network access                                       |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| [Baileys adapter](packages/baileys) | Filters the configured group, persists a delivery queue, resolves attachment handles and spends one reply handle per eligible tag or reply to the agent. Posts scheduled messages when enabled | Two WhatsApp TLS destinations through the gate       |
| [GOWA host adapter](packages/gowa)  | Filters signed webhooks to one group or direct chat and sends replies and enabled scheduled messages via GOWA REST                                                                             | Loopback to GOWA, which connects outside the gate    |
| [Core](src/core)                    | Stores revisions and jobs transactionally, enriches files, searches and composes answers                                                                                                       | Authenticated local operations over Unix sockets     |
| [Gate](src/gate)                    | Holds provider keys and the optional agent key for tool-permit, enforces URL and DNS policy, checks outgoing links and records redacted attempts                                               | Outbound internet access in the live Compose project |
| [Viewer](src/viewer)                | Read-only timeline, filters, request details and traces                                                                                                                                        | Loopback publication, optional private HTTPS proxy   |

A second worker handles replies while enrichment runs. Each adapter reports the replies it sends, so the agent's own answers are part of the record and a later question can build on them. When a member replies to one without a tag, the quick model decides whether to answer and the smart model writes the answer. The core waits up to 90 seconds from a tag for its own or quoted evidence, then reports pending or failed processing. Edits and deletes remove stale evidence from active retrieval and invalidate affected claims. **The source database retains revisions.**

With [scheduled tasks](docs/operations.md#scheduled-tasks) enabled, the model that answers a tag or an accepted reply can plan a later message: once at a date and time, after a delay, or repeating by a cron expression. The reply states the time. When a task is due, the model runs with the same lookups and the chat as it is then. It posts the result, stays silent if the task is to speak only when something has happened, or ends the task. Members list and cancel tasks by asking. Editing or deleting the message that asked for a task withdraws it.

Memory combines SQLite FTS5 with optional exact cosine search and nearby messages. An answer starts from the chat of the last 24 hours, or the newest 20 messages of the last 48 hours if those are more, an index of what the agent knows and the stored messages that best match the question, and is told how many messages and notes there are and which dates they span. From there the model can search the whole chat by word and meaning, keep a search to a period or a sender, read a period in order, read a long attachment part by part and read the notes by topic, category and date. It has up to 20 turns and three minutes for an answer. When lookups fill its prompt, it sums up the oldest ones and goes on. Imported history is reached the same way. The model that answers a tag or an accepted reply also decides what to keep: it can save notes with its answer, usually one or two. No keyword is needed. Each of these notes cites the message it answered and is removed when that message is edited or deleted.

What the agent knows is kept in two layers. **Notes** are the raw feed. Every 20 accepted originals, a consolidation job can write cited notes on people, projects, decisions and open items. **Memory pages** are written from them: a page for each person and each project, one for decisions, one for what is open, and an index with the core facts and a line for every page. Each answer sees the index and the newest notes that no page holds yet, and can read pages by path. After a consolidation, a background pass folds new notes into the pages with at most 20 page reads and writes. Each fact on a page names the messages behind it. When one of them is edited or deleted, the fact goes at once, and what the other messages still support is derived again. Markdown copies of both layers are generated from SQLite under `data/<mode>/core/notes/` and `data/<mode>/core/memory/`.

**Members decide how the agent talks**, by tagging it. The persona holds its voice, tone, language, what it calls people and when it cites. A second list holds length and formatting for WhatsApp. Both start with [defaults](src/core/memory/preferences.ts), which differ for a direct chat, or with a [starting persona](docs/operations.md#a-starting-persona) that the operator gives the instance. A member can have an entry added, replaced or removed, ask for an earlier one back or reset a list. The persona holds 2,500 characters and the WhatsApp list 200 words, so the agent merges or drops entries to make room. Nothing is erased: each entry keeps who asked for it, when, and what replaced it. Copies are under `data/<mode>/core/preferences/`. Neither list can change the fixed rules, the values or the actions in the [prompt](src/core/answer.ts).

Optional [GitHub lookups](docs/operations.md#github-lookups) let an answer read issues, pull requests, commits, CI runs and code in listed repositories. In the ones the operator names, a member can also ask the agent to [file or edit an issue](docs/operations.md#github-issues). With a [tool-permit](https://github.com/shivanker/tool-permit) server, members can ask for [API requests](docs/operations.md#api-requests) to services such as GitHub, Vercel, AWS and Cloudflare. That server keeps the credentials and decides by its owner's rules, or asks the owner, before a request runs. When that takes longer than a reply can wait, the agent says so and posts the outcome later. Documents, web pages and model output cannot change permissions.

The [provider guide](docs/models.md) covers independent smart and quick roles, mixed OpenAI and Anthropic deployments, speech and embeddings, and native video versus sampled frames. External search is opt-in. [Benchmark results](docs/benchmark.md) describe memory use and latency with synthetic history.

## Development

```sh
npm ci --ignore-scripts
npm run check
```

The media tests need FFmpeg and ffprobe with the `fd` protocol and an MP3 encoder. See [contributing](CONTRIBUTING.md) for the test layout and review checklist. Apart from tasks that a member scheduled and outcomes that a member asked for, proactive sending remains out of scope for v1.

[MIT license](LICENSE)
