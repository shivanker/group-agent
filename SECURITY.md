# Security and privacy

Treat this as a private, single-group service. Tell group members what it stores and which providers can receive their messages and files. Obtain their agreement before pairing or importing history. Use a dedicated test account first. The selected adapter and its WhatsApp client must be trusted with the entire linked account.

## Who can connect to what

[Compose](compose.yaml) runs the core, [Baileys adapter](packages/baileys/README.md) and import tools with `network_mode: none`. They have loopback and their mounted Unix sockets. They cannot connect directly to the internet, a LAN resolver or the viewer. The application does not depend on a model following instructions or an HTTP proxy environment variable for this boundary.

The [local HTTP layer](src/shared/rpc.ts) uses separate socket directories, per-route bearer secrets, body limits and a lifetime lock per listener. The bind mounts are part of the security boundary. Do not give these containers the Docker socket, host networking or a mount of the whole project. Within Compose, only the live gate has outbound internet access. The viewer has its own bridge and an additional Linux seccomp filter on its entrypoint that prevents it from initiating connections.

The optional [GOWA host adapter](packages/gowa/README.md) uses the same core and gate Unix sockets. Its systemd user unit limits home directory access with `ProtectHome=tmpfs` and specific bind mounts. It does not isolate the network. The adapter shares REST credentials and a webhook signing secret with GOWA v9.12.3. It verifies signed webhooks over loopback and filters events to one group. **The gate neither controls nor audits GOWA’s own network traffic.**

| Caller                      | Allowed operations                                                                            |
| --------------------------- | --------------------------------------------------------------------------------------------- |
| Adapter → core              | Deliver one scoped event                                                                      |
| Core → adapter              | Check a reply handle, retrieve media, submit a bound reply and check health                   |
| Adapter → gate              | Register posted URLs, verify reply links and request restricted CONNECT (Baileys only)        |
| Core → gate                 | Request a configured completion, embedding, transcription, approved page or structured search |
| Import tool → core and gate | Preview or commit historical messages and register imported URLs with a separate secret       |

The [host CLI](scripts/agent.ts) uses a separate operator credential to read aggregate job counts and requeue failed background work. Only the core mounts this credential. The CLI binds requests to the configured group. Neither the adapter, import tools nor the viewer have this access. Replies cannot be manually requeued.

The [model loop](src/core/answer.ts) can search group memory, look up notes, request a web search, read a permitted page or return an answer. It has five turns. It has no shell, file access, arbitrary HTTP tool, write tool or destination picker. Notes are untrusted evidence. Only a literal direct command writes an instruction. The adapter decides the destination and consumes the handle durably before sending. Baileys disables automatic link previews.

## Playground isolation

The [playground](docs/operations.md#private-playground) is separate from the audit viewer. The viewer keeps its read-only audit mount and inbound-only filter. The offline demo optionally accepts one Tailscale Serve origin on the viewer’s hostname at HTTPS port 4665. Tailnet access to that port permits uploads and synthetic drafts. Real-model sessions remain loopback-only. The demo uses that same filter on a separate loopback-published bridge and has no service credentials or persistent volumes.

In a private session the CLI forwards loopback TCP to a dedicated Unix socket. The worker has no network, adapter socket, WhatsApp session, provider key, core RPC token or write access to group storage. It sees only a read-only memory database or a temporary projection of the stopped GOWA intake queue. The question is a virtual passage without a reply handle. Only the configured model roles are available through a separate instance of the gate with a fresh socket secret, temporary source ledger, no adapter listener and disabled web tools. Gate audit retention still applies.

The worker checks the exact Host and POST Origin. A fresh session key protects private history and draft requests. Each private draft additionally requires a provider opt-in. The key stays in tab memory and never appears in URLs. Keep the terminal, browser and extensions private. Uploaded media and projected intake text use temporary memory-backed storage. An abrupt host process kill can leave private session files under `/dev/shm/group-agent-*` until cleanup or reboot. No preview listens for new group messages.

## What the gate enforces

- [Provider operations](src/gate/providers.ts) build the request URL, method, model, credentials and tool configuration inside the gate. The caller supplies bounded inputs. The only hosted tool is the configured native video reader. See [provider contracts](docs/models.md).
- [Baileys transport](src/gate/tunnel.ts) accepts authenticated CONNECT only to `web.whatsapp.com:443` and `mmg.whatsapp.net:443`. The adapter verifies TLS. The gate can see the tunnel destination, lifetime and byte counts. It cannot inspect the encrypted frames, media paths or which chat an encrypted send addresses. **The adapter enforces group scope.** The gate disables CONNECT when `WHATSAPP_TRANSPORT=gowa`.
- [URL provenance](src/gate/sources.ts) stores digests of exact posted and search-result URLs. The caller cannot approve a new URL through the core gate socket. Edits replace grants and deletion removes the source. A separate source can still authorize the same URL. Historical grants allow citation. Reading them depends on the current historical-fetch setting. Switching off search stops new searches. It does not erase results already returned.
- [Page reads](src/gate/pages.ts) require a current grant at every hop, including a redirect to HTTPS or a new hostname. Shorteners and ordinary redirects can therefore fail. The [transport](src/gate/network.ts) accepts HTTP(S) on default ports, rejects private and special-use addresses, checks every DNS answer, pins a public address and preserves the original TLS identity. No automatic redirects or cookies. Page bodies are limited to 1 MiB and four redirects, with a separate per-hop timeout. A tool-free reader summarizes text without group memory.
- [Reply links](src/shared/links.ts) must pass the exact URL and destination checks too. If the parser recognizes only part of a URL, the agent masks the whole token and grants no access to the prefix. Ambiguous links, including bare domains, can cause a reply to omit the link or withhold the answer. DNS checks may disclose the hostname to a resolver even when page reading is disabled.
- [Web search](src/gate/search.ts) uses one fixed Parallel MCP tool. The query uses at most six terms and 80 characters derived from the current tag. The gate permits five search sessions per minute. Names and private terms can still leave the group. Search is off by default.

## Data handling

- **Baileys adapter** stores linked-device credentials, protocol state, participant mappings, media references and pending deliveries. User-level logging is suppressed. Baileys must still process account-level traffic and protocol keys. Expiring and view-once messages are skipped when identifiable. Avoid disappearing-message groups.
- **GOWA** can auto-download media to disk across the entire account, including unrelated chats, before the adapter filters events. Protect GOWA’s session, media and credentials as well as the adapter queue.
- **Core** stores accepted text, captions, timestamps, opaque handles, keyed participant labels, revision history, derived text, vectors, jobs and citations. Edits and deletions invalidate active search results and directly cited notes. They do not securely erase old rows, indirect summaries, backups or material already sent to a provider. Markdown files are local projections. Nothing at rest is encrypted by the application.
- **Models** can receive excerpts, prior notes, transcriptions and selected images, documents, audio and videos for processing. This includes untagged messages and committed imports. Text processing masks numeric mentions and recognized URLs and uses request-local references for links. It cannot identify all sensitive prose or redact the contents of a file. The original page URL is sent to its destination when reading is enabled. Even a permitted request can reveal interest in a topic. Review each provider's terms and retention controls.
- **Media in the core** stays in memory or a private temporary directory. FFmpeg tools run with bounded input, output, codec access and time, in the network-disabled core container. They share its process boundary and filesystem permissions. This does not isolate a compromised decoder from group memory. Keep images patched and verify limits after upgrades.
- **Gate audit** records operations and decisions before network access, then updates outcomes. It includes timestamps, destination origins, provider and model identifiers, correlation IDs, URL source labels, status and byte counts. It omits HTTP bodies, credentials, cookies, paths and query strings. Hostnames, timing and usage patterns can still be sensitive. `AUDIT_DAYS` controls deletion of completed entries. The source ledger and conversation have separate lifetimes.
- **Viewer** reads only the audit directory. It accepts loopback and, when explicitly configured, one Serve origin. It has no separate login. Anyone with host access or permitted access to that tailnet endpoint may see the audit. Keep it private. Never use a public tunnel.

## Operational limits

The host operator, Docker administrators, the gate and the adapter are trusted. The gate constrains application traffic but is not protected against an administrator or a compromised gate. Malicious material can still produce an inaccurate or inappropriate model answer. Review results before relying on them. No inference budget or billing cap is enforced here. Use provider-side limits.

Backups and previous state retained during restore contain linked-device secrets, provider keys and conversation data. Protect `private/` and all off-host copies. Only restore a trusted snapshot. The checksum manifest is unauthenticated.

If credentials may have leaked, stop live services, unlink the device in WhatsApp, revoke affected provider credentials and account for any backups. Replacing the member-label secret changes future participant labels. Restoring an earlier adapter database can restore already spent handles. Do not blindly replay old state.

Report security issues privately to the maintainer. Include a minimal synthetic reproduction and the commit ID. Never post login QR codes, session files, real messages, raw exports, API keys or unredacted logs in an issue.
