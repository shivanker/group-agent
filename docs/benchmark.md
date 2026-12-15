# Offline memory benchmark

Run from the repository root with Node 24.14+ and dependencies installed. This is opt-in and uses a fresh private directory under `.scratch/`, removed on success or error. It needs no account, credentials, network or chat export.

```sh
node scripts/benchmark.ts
node scripts/benchmark.ts --messages 5000
node scripts/benchmark.ts --dimensions 384 --queries 40
```

Defaults are 20,000 messages (multiples of 500, minimum 1,000), 1,536 dimensions (128–8,192) and 40 timed searches per mode. The generator simulates 64 senders in short bursts across eight topics. Each embedding mixes a dense signed topic vector with deterministic text-specific noise. The core normalizes and stores float32 vectors.

- **INGEST** times 16,000 live calls to `Memory.ingest` including validation, SQLite commits, FTS and enqueueing. **BACKFILL** parses 4,000 older synthetic export lines, checks for overlap and ingests them. **REIMPORT** parses them again and exercises duplicate rejection.
- **MUTATE** applies 320 edits and 160 deletes twice, once before and once after the initial drain. **DRAIN** runs the real worker serially with local embedding generation and empty note responses. The store reopens with one claimed job outstanding, then again after both drains.
- **PASS** requires the expected job counts, no unfinished or failed work, duplicate suppression, stale content removal, correct retrieval of an edit and an import, and agreement with an in-memory reference for every active revision, FTS body and embedding length.

## Lima results, 15 December 2026

Debian 13 arm64 VM, 12 vCPUs, 23 GiB visible RAM, ext4 virtual disk, Node 24.20.0, SQLite 3.53.4, core at `594cfbe`. The table shows the first run of each configuration on a shared VM. Query cells show p50 / p95 milliseconds for `Memory.search` including context and passage loading. Each mode has three warmups followed by 40 serial topic and two-word searches, excluding query vector generation and assertions.

| Messages × dimensions | Live msg/s | First drain jobs/s |      FTS ms |      Cosine ms |       Hybrid ms | SQLite MiB | Peak RSS MiB |
| --------------------- | ---------: | -----------------: | ----------: | -------------: | --------------: | ---------: | -----------: |
| 5,000 × 1,536         |      1,363 |                489 | 1.57 / 2.24 |  23.83 / 27.58 |   25.73 / 30.74 |       40.9 |        203.8 |
| 20,000 × 1,536        |      1,238 |                453 | 5.90 / 9.11 | 95.67 / 109.84 | 104.80 / 115.80 |      163.2 |        307.1 |
| 20,000 × 384          |      1,307 |                611 | 5.33 / 8.31 |  49.55 / 78.00 |   46.68 / 78.92 |       53.1 |        301.2 |

The default run ingested live messages in 12.92 s, backfilled in 4.14 s and rejected the repeat in 0.07 s. The first drain took 45.99 s for 19,840 embeddings and 1,000 consolidations. The second took 0.55 s for 320 replacement embeddings. All 19,680 active messages passed verification. A repeat with extra stale-vector assertions also passed, with 539 jobs/s on the first drain and 120.42 / 133.63 ms hybrid latency. Allow for run-to-run variation.

[Exact cosine search](../src/core/memory/search.ts) synchronously scans about 115 MiB of active vector data per default query. Quadrupling history roughly quadrupled median hybrid latency. Smaller vectors cut disk use and latency substantially here. Test relevance before changing embedding models or dimensions. If responsiveness under concurrent load matters, measure event-loop delays and evaluate moving the scan off the main thread.

RSS includes Node, SQLite, the generated corpus and the reference map. Reopening the store leaves OS caches warm. The workload excludes HTTP, media, provider latency and note writes. Synthetic timings cannot predict production capacity or retrieval quality.
