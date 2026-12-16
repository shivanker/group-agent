# Provider contracts

These are reviewed presets as of 15 December 2026. The gate resolves `latest` from [presets.ts](../src/shared/presets.ts), logs the IDs on startup, and records the configured model for each call. The preset never consults a remote alias or silently changes providers. Check access and pricing on the account before enabling live operation. An explicit model ID stays with its configured provider.

| Role  | OpenAI          | Anthropic          |
| ----- | --------------- | ------------------ |
| smart | `gpt-6.3-astra` | `claude-opus-5-5`  |
| quick | `gpt-6-luna`    | `claude-haiku-5-5` |

The gate sets [Claude effort](https://platform.claude.com/docs/en/build-with-claude/effort) to `medium` for Opus 5.5 and `high` for Haiku 5.5. This applies to both the pinned IDs and the matching `latest` presets. Other models keep their provider defaults.

Both lines support images and text. Attachments use **quick**, and so does the decision whether to answer an untagged reply to the agent. Set `QUICK_PROVIDER=openai` and `QUICK_MODEL=gpt-6.3-astra` for native video analysis. See the [OpenAI model list](https://developers.openai.com/api/docs/models), [Claude model IDs](https://platform.claude.com/docs/en/models/overview), [OpenAI PDF inputs](https://developers.openai.com/api/docs/guides/pdf-files), and [Claude PDF inputs](https://platform.claude.com/docs/en/build-with-claude/pdf-support).

- OpenAI uses the [Responses API](https://developers.openai.com/api/docs/quickstart) with `store: false`. Claude uses [Messages](https://platform.claude.com/docs/en/api/messages/create). The application sends inline image and PDF data. No provider web tools or remote MCP servers are available to either role.
- The one server-side tool enabled for Astra is [video_read](https://developers.openai.com/api/docs/guides/tools-video-understanding). For a supported video up to the application's 24 MiB cap, the gate uploads the original to OpenAI, references that file for the request, then requests deletion even on a failed completion. It sets a [one-hour expiry](https://developers.openai.com/api/reference/resources/files/methods/create) in case of interruption. A deletion failure is recorded in the audit. Never assume this removes provider safety logs. The default quick models instead receive timestamped frames and a transcript. Other IDs use the same fallback until their file support is verified.
- [Transcription](https://developers.openai.com/api/docs/guides/speech-to-text) defaults to `gpt-transcribe`. Segment times are retained if supplied. The optional `whisper-1` path requests them explicitly and is scheduled for retirement on 26 February 2027. [Embedding](https://developers.openai.com/api/docs/guides/embeddings) defaults to `text-embedding-3-small`. Both services use **OpenAI** even when both chat roles are Claude. Select `off` independently to avoid those calls.
- External search uses the [Parallel MCP web_search tool](https://docs.parallel.ai/integrations/mcp) on its keyless endpoint. It defaults to off. If enabled, up to six terms from a tagged question can leave the group. Names and other sensitive information may still appear in them. The model cannot supply different terms from its own context.

When changing presets, check the linked provider docs for the exact model IDs, inputs, API, storage and deprecation dates. Update the capability checks and exercise the [provider fixtures](../test/gate/providers.test.ts) before an opt-in live smoke test. Fixtures check request and response handling without representing paid account access.
