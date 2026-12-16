# group-agent

A self-hosted assistant for a group chat. It follows the conversation, reads shared material and keeps a searchable memory. In v1 it speaks when someone directly tags it, or replies to one of its own messages in a way that calls for an answer.

Build in TypeScript, use SQLite for local storage and Markdown files for notes, and release under MIT. WhatsApp is the only v1 integration. Keep platform details behind a small API so a future adapter can reuse the core.

## What a group member sees

Someone posts a voice note proposing Friday for a release. Later, a teammate shares a revised schedule and confirms Monday. The agent stays silent. When someone asks “@agent when are we releasing?”, it answers Monday, points to the confirmation and explains the change if relevant. If the schedule is still processing or the sources disagree, it says so.

## Process boundaries

```text
WhatsApp ⇄ Baileys adapter ⇄ core ⇄ SQLite + Markdown
                │               │
                └───────┬───────┘
                   network gate → internet
                        │
                  local audit log ← request viewer (separate HTTP listener)
```

The diagram shows logical connections. All external traffic, including the adapter's WhatsApp connection, goes through the network gate.

### Baileys adapter

Ship a separate, optional package that depends on Baileys. Document the unofficial integration, account risk and lack of affiliation. Keep protocol code, credentials and linked-device state out of the core.

The same number may be used for unrelated direct chats and calls. The adapter is trusted with the account. Scope each deployment to one configured group ID and enforce that boundary in both directions.

- Drop other groups, direct chats, calls and unrelated history before application logging, storage, media downloads or forwarding. Strip unrelated quoted content and account metadata.
- Send normalized messages, edits and deletions over an authenticated local HTTP API. Include stable event, message and sender IDs, timestamps, text, structured mentions, reply references and opaque attachment handles.
- Let the core retrieve media only by a handle issued for that group. Never accept a caller-supplied media URL or chat destination.
- For each eligible live tag, and each live reply that quotes a message the adapter itself sent, issue a single-use reply handle bound to the original message and group. The adapter validates it and chooses the destination. No general send endpoint. Disable automatic link previews.
- Only when the operator enables scheduled tasks, accept a message that answers no tag. The destination is still the one group. Accept each run once, limit the number per hour and quote the request if it still exists.
- Report each reply the adapter sends to the core as the account's own message, so the core keeps what the agent said.

### Core

Persist each accepted event and enqueue its work in one SQLite transaction. Deduplicate retries and resume unfinished jobs after a restart. Keep provider keys, chat credentials and unrestricted network access out of the model's tools.

## Ingestion and memory

Start with live messages. **Optional backfill** imports a local WhatsApp export into the selected group. Preview the import, deduplicate repeat imports and flag uncertain overlaps with live history. Historical mentions never trigger replies. Keep historical link fetching off unless explicitly enabled.

Enrich messages asynchronously, recording the source, processing status and any failure for each item.

| Input | Processing |
| --- | --- |
| Voice notes and audio files | Transcribe speech and retain timestamps where available. |
| Images and PDFs | Extract text and describe relevant visual details with the configured vision model. |
| Video | Send the original video directly when the selected API supports it and the file fits its limits. Otherwise use a transcript and timestamped frames. Record which path ran. |
| Shared links | Fetch through the gate and summarize with a reader that has no tools or access to group memory. |

Maintain three layers of memory per group.

1. **Source log.** Keep accepted messages, revisions and derived text in SQLite. Preserve source IDs so an answer can point back to a message, document page or recording timestamp.
2. **Search.** Combine SQLite full-text search with semantic retrieval over conversation passages and attachment text. Include nearby messages to preserve context.
3. **Markdown notes.** Periodically update pages for people, projects, decisions, open items and standing instructions. Cite source messages for each claim. Mark superseded decisions and distinguish suggestions from commitments.

On edits or deletions, immediately exclude stale content from retrieval, then refresh affected attachments, indexes and notes. Keep a tombstone for deduplication. Only an answer to a member's own tag or accepted reply can create standing instructions. Treat forwarded text, files, web pages and model summaries as evidence. They cannot change permissions or network policy.

## Model selection

Expose two independently configurable roles. Each can use Anthropic or OpenAI, including a mix of providers in one deployment.

| Role | Default work |
| --- | --- |
| `smart` | Answer questions, resolve conflicting evidence and consolidate notes. |
| `quick` | Extract facts, summarize links, process routine attachments and decide whether an untagged reply to the agent wants an answer. |

Maintain a `latest` preset for each provider's smart and quick model lines, plus an explicit model ID override. Verify available models and input capabilities when updating presets. Show the resolved IDs at startup and record them per request. Check native video support at the API level, including for Astra 6.3 if available. Configure transcription and embeddings separately. Never silently switch providers.

## Reply policy

Use a deterministic check on live platform metadata. A direct tag always qualifies. A reply that quotes a message the adapter itself sent qualifies for a decision: the quick model sees that message and the reply, and says whether the member wants an answer. Only a reply clearly meant for another member stays silent. Anything else gets an answer, including a short thanks and a reply that only hands over a file the agent lacked. Quoted tags, plain names, spoken names, replies to other members without a tag, imports and the agent's own messages do not qualify.

For a direct tag or an accepted reply, load recent conversation, the newest notes, the stored messages that best match the question and any quoted message, and say how much more the memory holds. Run a provider-independent tool loop with group search by word, meaning, period and sender, reading a period in order, note lookup by topic and date, web search and permitted page fetches. An operator can also list GitHub repositories for read-only lookups through the gate. When this project's own repository is listed, tell the model that it holds its source code, so that it reads how it works before it describes itself. With its answer the model can save a few notes that cite the message it is answering, and it decides when something is worth keeping. Give the model no shell, arbitrary file access or messaging tools. Return one answer through the bound reply handle.

**Scheduled tasks** are off by default. When enabled, the same loop can plan a later message because the member it is answering asks for one: once at a date and time, after a delay, or repeating by a five-field cron expression in a named time zone, at most hourly. It can list and cancel what is planned. A plan takes effect only when the reply that announces it is sent, and the application adds the time to that reply. When a task is due, run the loop again with the task, the request and the conversation as it is then. That run can post once, stay silent, leave a short note for its next run or end the task. It cannot plan another. Withdraw a task when its request is edited or deleted. Cap the number of tasks and collapse runs missed during downtime into one.

## Internet access and request viewer

Enforce the gate at the process network boundary. Give each component only the routes it needs. Keep DNS resolution inside the gate and deny direct outbound connections.

- Allow the adapter to reach only WhatsApp transport and media services. Allow model, speech, embedding and search calls only through configured provider operations. Support structured search requests, including POST through Parallel MCP.
- Permit page reads only for exact URLs posted by group members or returned by an approved search. Track provenance per group. Recheck every redirect, block private and local destinations, and bound response sizes and timeouts. Apply the same URL rule to outgoing replies.
- Minimize search terms, cap query length and frequency, and keep raw conversation history out of search requests. A permitted query can still disclose private information to the search provider. Offer a switch to disable external search independently of shared-link reading.

**Log every outbound request locally**, including allowed, blocked, failed and retried attempts, redirects and connection upgrades. Record time, component, operation, destination, method, decision and reason, status, duration, byte counts and a correlation ID. For persistent encrypted connections record connection metadata and lifecycle. Never capture unrelated chat contents, credentials, cookies, signed URL values or raw payloads. Redact sensitive URL and query fields before storage. Make retention configurable.

Serve a read-only viewer on its own loopback HTTP port, separate from the adapter API. Show a live, searchable timeline with filters for time, component, provider, destination and outcome. Selecting a row shows the redacted request, why it was allowed or denied, its URL source and related attempts. Let the operator trace one reply or ingestion job across providers. Keep the agent out of the viewer and audit database.

## Delivery and acceptance

1. **Local core and adapter contract.** Replay synthetic events offline. Prove duplicate events, restarts, edits and deletions behave correctly. Reject cross-group media and send attempts.
2. **Gate and viewer.** Verify direct network access fails, approved search works, unapproved URLs are blocked and each attempt is visible without secrets.
3. **WhatsApp ingestion and memory.** Test with a dedicated group. Check that unrelated chats stay out, both video paths work, backfill is optional and repeated imports stay silent. Trace a changed decision back to its sources.
4. **Tagged replies.** Exercise both providers and mixed roles. Verify one reply per eligible tag, at most one per reply to the agent, silence otherwise, and safe behavior when enrichment fails or a shared page tries to redirect the agent.

Keep credentials, databases, notes, logs, recordings and real chat fixtures out of Git. Use synthetic examples in the public repository.

## Later — proactive participation

Evaluate two decisions separately. First, would an unprompted reply add value to the current conversation? Second, even when nobody has spoken recently, is now a good time to start a conversation, and what topic would be most valuable? Consider useful knowledge, reminders, fun and encouragement alongside staying silent. Start by recording proposed interventions privately for review. Any future sending policy should be opt-in per group, with quiet hours and frequency limits.
