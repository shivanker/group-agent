# Provider contracts

These are reviewed presets as of 15 December 2026. The gate resolves `latest` from [presets.ts](../src/shared/presets.ts), logs the IDs on startup, and records the configured model for each call. The preset never consults a remote alias or silently changes providers. Check access and pricing on the account before enabling live operation. An explicit model ID stays with its configured provider.

| Role  | OpenAI          | Anthropic          |
| ----- | --------------- | ------------------ |
| smart | `gpt-6.3-astra` | `claude-opus-5-5`  |
| quick | `gpt-6-luna`    | `claude-haiku-5-5` |

The gate sets [Claude effort](https://platform.claude.com/docs/en/build-with-claude/effort) to `medium` for Opus 5.5 and `high` for Haiku 5.5. This applies to both the pinned IDs and the matching `latest` presets. Other models keep their provider defaults.

Both lines support images and text. Attachments use **quick**, and so does the decision whether to answer an untagged reply to the agent. Set `QUICK_PROVIDER=openai` and `QUICK_MODEL=gpt-6.3-astra` for native video analysis. See the [OpenAI model list](https://developers.openai.com/api/docs/models), [Claude model IDs](https://platform.claude.com/docs/en/models/overview), [OpenAI PDF inputs](https://developers.openai.com/api/docs/guides/pdf-files), and [Claude PDF inputs](https://platform.claude.com/docs/en/build-with-claude/pdf-support).

- OpenAI uses the [Responses API](https://developers.openai.com/api/docs/quickstart) with `store: false`. Claude uses [Messages](https://platform.claude.com/docs/en/api/messages/create). The application sends inline image and PDF data. No provider web tools or remote MCP servers are available to either role.
- The one server-side tool enabled for Astra is [video_read](https://developers.openai.com/api/docs/guides/tools-video-understanding). For a supported video up to the application's 24 MiB cap, the gate uploads the original to OpenAI, references that file for the request, then requests deletion even on a failed completion. It sets a [one-hour expiry](https://developers.openai.com/api/reference/resources/files/methods/create) in case of interruption. A deletion failure is recorded in the audit. Never assume this removes provider safety logs. The default quick models instead receive timestamped frames and a transcript, in two calls for all but the shortest clips. The first shows 8 frames and asks how closely to watch. The second describes the video from up to 200 frames, which costs accordingly more. Other IDs use the same fallback until their file support is verified.
- [Transcription](https://developers.openai.com/api/docs/guides/speech-to-text) defaults to `gpt-transcribe`. A recording goes out as one mono MP3 of up to an hour, about 14.4 MB. Segment times are retained if supplied. The optional `whisper-1` path requests them explicitly and is scheduled for retirement on 26 February 2027. [Embedding](https://developers.openai.com/api/docs/guides/embeddings) defaults to `text-embedding-3-small`. Both services use **OpenAI** even when both chat roles are Claude. Select `off` independently to avoid those calls.
- External search uses the [Parallel MCP web_search tool](https://docs.parallel.ai/integrations/mcp) on its keyless endpoint. It defaults to off. If enabled, up to six terms from a tagged question can leave the group. Names and other sensitive information may still appear in them. The model cannot supply different terms from its own context.

## Time and length

A provider may take three minutes for a completion or an upload and five for a transcription. The core can ask for less, or for up to five minutes, for one completion. A reply holds up to 32,000 tokens, including the model's reasoning. A reply that is cut off at that length is refused.

## Prompt caching

An answer takes several calls, and each repeats the prompt of the one before and adds to it. The core says where its prompt may be split, and the gate sends one text block for each piece. The joined text stays the same. This was checked against the provider docs on 1 January 2027 and with mock requests, not against a live API.

- **Claude** ([docs](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)): the gate marks the system prompt and the ends of the last two pieces before the changing part, three of the four marks that a request may have. Claude stores the text up to each mark and looks back from a mark over 20 blocks for text that an earlier call stored. A call can therefore add several blocks and still find the one before. An entry lasts five minutes and each use renews it. Claude Opus 5.5 caches from 512 tokens, older models from up to 4,096. A shorter prompt is processed without the cache and without an error.
- **OpenAI, GPT-5.6 and later** ([docs](https://developers.openai.com/api/docs/guides/prompt-caching)): these models do not find a repeated beginning by themselves. They store and look up text only at a mark, and by default the one mark is at the end of the message, which changes with each call. So the gate switches that mark off and sets its own at the ends of the last four pieces, which is the most that a request can store. Text is cached from 1,024 tokens and lasts at least 30 minutes. Without pieces nothing is marked, which also avoids the higher price for storing text that no later call reads. The system prompt goes into `instructions`, which cannot hold a mark and which GPT-6.2 and later never cache. The list of these models is in [providers.ts](../src/gate/providers.ts). Extend it when you choose a new one.
- **Any other OpenAI model**, and a call with the video tool, gets the prompt as one text and the provider's default caching.

## Daily budget

`DAILY_BUDGET_USD` caps what the smart model costs within 24 hours. The default is 20 US dollars, and 0 means no cap. The gate adds up the cost of each smart completion in its private ledger, from the token counts in the provider's response. Tokens read from or stored in the prompt cache count at their own price. When the sum has reached the budget, the gate refuses smart calls until enough of it is more than 24 hours old, and the viewer shows `daily budget used up`. The quick model, transcription and embeddings neither count nor stop.

The prices are in [presets.ts](../src/shared/presets.ts), taken on 1 January 2027 from the pages of [OpenAI](https://developers.openai.com/api/docs/pricing) and [Anthropic](https://platform.claude.com/docs/en/about-claude/pricing). They include the higher prices for a long prompt: above 272,000 tokens for OpenAI and above 100,000 for Claude Haiku 5.5. **Check them when you change a model or a provider changes its prices.**

This is an estimate, so keep a limit at the provider too:

- A model ID that is not in the table counts at its highest prices, 10 US dollars for a million input tokens and 50 for output. That is too much for most models and too little for a few, such as `gpt-5.5-pro`.
- A call that fails without token counts adds nothing, although the provider may bill it. That includes one that runs into the timeout.
- Calls already under way when the budget is reached still finish, so the sum can end above it.
- Surcharges, such as the one for regional processing, and taxes are not included.

## Changing presets

When changing presets, check the linked provider docs for the exact model IDs, inputs, API, storage and deprecation dates. Update the capability checks, the prices and the list of models with cache marks, and exercise the [provider fixtures](../test/gate/providers.test.ts) before an opt-in live smoke test. Fixtures check request and response handling without representing paid account access.
