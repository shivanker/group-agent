// Opt in with node scripts/benchmark.ts. See docs/benchmark.md for the workload.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { parseExport } from '../src/core/backfill.ts';
import { Memory } from '../src/core/memory/index.ts';
import { runNext, type WorkerOptions } from '../src/core/worker.ts';
import type { ChatEvent } from '../src/shared/event.ts';

const { values } = parseArgs({
  options: {
    messages: { type: 'string', default: '20000' },
    dimensions: { type: 'string', default: '1536' },
    queries: { type: 'string', default: '40' },
  },
});
const count = Number(values.messages);
const dimensions = Number(values.dimensions);
const queries = Number(values.queries);
assert(
  Number.isSafeInteger(count) && count >= 1000 && count % 500 === 0,
  'Use at least 1000 messages in multiples of 500',
);
assert(
  Number.isInteger(dimensions) && dimensions >= 128 && dimensions <= 8192,
  'Use 128–8192 dimensions',
);
assert(Number.isSafeInteger(queries) && queries > 0, 'Use a positive query count');

const groupId = 'synthetic';
const topics = ['launch', 'billing', 'design', 'hiring', 'support', 'budget', 'training', 'travel'];
const phrases = [
  'Can someone review the latest draft before we meet?',
  'Thanks 👍',
  'Friday still works for me.',
  'I checked with the team. We need another day to finish the review and send out the update.',
  'Any news?',
  'Confirmed for Monday. I’ll update the calendar.',
  'Could we move this to Thursday instead?',
];

// Dense, signed topic vectors plus deterministic text-specific noise. Memory normalizes to float32.
function noise(text: string) {
  let state = createHash('sha256').update(text).digest().readUInt32LE() || 1;
  const vector: number[] = [];
  for (let i = 0; i < dimensions; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    vector.push(state / 2 ** 31);
  }
  return vector;
}
const centers = new Map(topics.map((topic) => [topic, noise('center ' + topic)]));
function embed(text: string) {
  const center = centers.get(text.split(' ', 1)[0]!);
  assert(center);
  return noise(text).map((x, i) => center[i]! + 0.6 * x);
}

function message(i: number): ChatEvent {
  const topic = topics[Math.floor(i / 9) % topics.length];
  const subject = i % 5 === 0 ? topic : `${topic} #${Math.floor(i / 9)}`;
  const text = `${subject} ${phrases[i % phrases.length]}`;
  return {
    groupId,
    messageId: 'm' + i,
    eventId: 'e' + i,
    senderId: 'member' + (i % 64),
    timestamp: Date.UTC(2025, 0, 1) + Math.floor(i / 9) * 3_600_000 + (i % 9) * 23_000,
    text: i % 10 === 0 || i % 100 <= 6 ? `${text} See ticket${i}.` : text,
    origin: 'live',
    kind: 'message',
    forwarded: false,
    fromMe: false,
    mentionsSelf: false,
    mentions: [],
    attachments: [],
  };
}

const mib = (bytes: number) => +(bytes / 2 ** 20).toFixed(1);
// Linux getrusage can carry a previous executable's peak across exec.
function peakRssMiB() {
  const kib =
    process.platform === 'linux'
      ? Number(/^VmHWM:\s+(\d+)/m.exec(readFileSync('/proc/self/status', 'utf8'))?.[1])
      : process.resourceUsage().maxRSS;
  return mib(kib * 1024);
}

function report(phase: string, start: number, n: number) {
  const elapsed = performance.now() - start;
  console.log(phase, {
    n,
    seconds: +(elapsed / 1000).toFixed(3),
    perSecond: Math.round((1000 * n) / elapsed),
    rssMiB: mib(process.memoryUsage.rss()),
  });
}

async function drain(memory: Memory, expectedEmbeds: number, expectedBatches: number) {
  let embeds = 0;
  let batches = 0;
  const unexpected = async (): Promise<never> => assert.fail('Unexpected external operation');
  const worker: WorkerOptions = {
    memory,
    adapter: { media: unexpected, reply: unexpected },
    features: { embeddings: true, webSearch: false, pages: false, nativeVideoMaxBytes: 0 },
    gate: () => ({
      read: unexpected,
      search: unexpected,
      github: unexpected,
      issue: unexpected,
      apiConnections: unexpected,
      api: unexpected,
      checkApi: unexpected,
      transcribe: unexpected,
      embed: async (text) => {
        embeds++;
        return embed(text);
      },
      complete: async () => {
        batches++;
        return '{"notes":[]}';
      },
    }),
  };
  let jobs = 0;
  const start = performance.now();
  while (await runNext(worker)) jobs++;
  report('DRAIN', start, jobs);
  assert.equal(embeds, expectedEmbeds);
  assert.equal(batches, expectedBatches);
  assert.equal(jobs, embeds + batches);
}

function search(memory: Memory, active: Map<string, ChatEvent>) {
  for (const mode of ['FTS', 'SEMANTIC', 'HYBRID']) {
    const times: number[] = [];
    for (let i = 0; i < queries + 3; i++) {
      const topic = topics[i % topics.length]!;
      const query = i % 3 === 0 ? topic : topic + (i % 3 === 1 ? ' review' : ' Monday');
      const vector = mode === 'FTS' ? undefined : embed(query);
      const start = performance.now();
      const hits = memory.search(mode === 'SEMANTIC' ? '' : query, vector);
      const elapsed = performance.now() - start;
      if (i >= 3) times.push(elapsed);
      assert.equal(hits.length, 12);
      assert.equal(new Set(hits.map((p) => p.event.messageId)).size, hits.length);
      for (const { event } of hits) assert.deepEqual(event, active.get(event.messageId));
      const first = hits[0]!.event.text;
      if (mode === 'SEMANTIC') assert(first.startsWith(topic + ' '));
      else assert(query.split(' ').some((word) => first.includes(word)));
    }
    times.sort((a, b) => a - b);
    const percentile = (p: number) => +times[Math.ceil(times.length * p) - 1]!.toFixed(2);
    console.log(mode, {
      p50ms: percentile(0.5),
      p95ms: percentile(0.95),
      rssMiB: mib(process.memoryUsage.rss()),
    });
  }
}

// Inspect the persisted store only after releasing Memory's exclusive lock.
function verify(file: string, active: Map<string, ChatEvent>, mutations: number) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = (sql: string) => db.prepare('SELECT count(*) AS n FROM ' + sql).get()!.n;
    assert.equal(rows('events'), count + mutations);
    assert.equal(rows('active'), active.size);
    assert.equal(rows('passages'), active.size);
    assert.equal(
      rows("jobs WHERE status NOT IN ('done','cancelled') OR kind NOT IN ('embed','consolidate')"),
      0,
    );
    for (const row of db
      .prepare(
        `SELECT message_id,event_id,body,length(embedding) AS bytes
      FROM active LEFT JOIN passages ON passages.rowid=active.id`,
      )
      .iterate()) {
      const expected = active.get(String(row.message_id));
      assert(expected);
      assert.equal(row.event_id, expected.eventId);
      assert.equal(row.body, expected.text);
      assert.equal(row.bytes, dimensions * 4);
    }
  } finally {
    db.close();
  }
}

async function benchmark(dataDir: string) {
  const open = () => new Memory({ groupId, dataDir, embeddings: true, fetchImportedLinks: false });
  const history = count / 5;
  const live = Array.from({ length: count - history }, (_, i) => message(history + i));
  const transcript = Array.from({ length: history }, (_, i) => {
    const event = message(i);
    const date = new Date(event.timestamp).toISOString().slice(0, 19).replace('T', ', ');
    return `[${date}] ${event.senderId}: ${event.text}`;
  }).join('\n');
  const parse = () => parseExport(transcript, { groupId, dayFirst: true, offsetMinutes: 0 });
  const active = new Map<string, ChatEvent>();
  let memory = open();
  let mutations = 0;
  try {
    let start = performance.now();
    for (const event of live) assert(memory.ingest(event));
    report('INGEST', start, live.length);
    for (const event of live) active.set(event.messageId, event);

    start = performance.now();
    const parsed = parse();
    assert.equal(parsed.events.length, history);
    for (const event of parsed.events) {
      assert(!memory.overlaps(event.timestamp, event.text));
      assert(memory.ingest(event));
      active.set(event.messageId, event);
    }
    report('BACKFILL', start, history);
    start = performance.now();
    const repeated = parse().events;
    assert.equal(repeated.length, history);
    for (const event of repeated) assert(!memory.ingest(event));
    report('REIMPORT', start, history);

    // Mutate different messages before and after embedding. Avoid every twentieth batch anchor.
    function revise(offset: number) {
      const changes: ChatEvent[] = [];
      for (let i = offset; i < live.length; i += 100) {
        for (const [j, event] of live.slice(i, i + 3).entries()) {
          const text = j === 2 ? '' : `launch Revised deadline for update${i + j} is Tuesday.`;
          changes.push({
            ...event,
            eventId: 'revision-' + event.eventId,
            kind: text ? 'edit' : 'delete',
            text,
            timestamp: event.timestamp + 120_000,
          });
        }
      }
      const start = performance.now();
      for (const event of changes) assert(memory.ingest(event));
      report('MUTATE', start, changes.length);
      mutations += changes.length;
      for (const event of changes) {
        if (event.kind === 'delete') active.delete(event.messageId);
        else active.set(event.messageId, event);
        assert.deepEqual(memory.get(event.messageId)?.event, active.get(event.messageId));
      }
    }
    revise(1);
    const interrupted = memory.claim();
    assert.equal(interrupted?.kind, 'embed');
    memory.close();
    memory = open();
    assert(!memory.current(interrupted));
    assert(!memory.ingest(live[0]!));
    await drain(memory, active.size, count / 20);
    // Both originals are already indexed. Their stale ticket terms must disappear immediately.
    assert.equal(memory.search('ticket' + (history + 4))[0]?.event.eventId, live[4]!.eventId);
    revise(4);
    assert.deepEqual(memory.search(`ticket${history + 4} ticket${history + 6}`), []);
    // Neither message has a current vector until the next drain.
    for (const original of [live[4]!, live[6]!]) {
      const nearest = memory.search('', embed(original.text))[0]!;
      assert.notEqual(nearest.event.messageId, original.messageId);
    }
    assert(!memory.ingest(live[6]!));
    assert.equal(memory.get(live[6]!.messageId), undefined);
    await drain(memory, live.length / 50, 0);
    memory.close();
    memory = open();
    assert.equal(memory.claim(), undefined);
    search(memory, active);
    // An exact vector match for a unique edit has cosine 1. Check the winning revision
    // independently of topic clustering and whether lexical results participate.
    const edit = active.get(live[4]!.messageId)!;
    const vector = embed(edit.text);
    for (const query of ['', 'update4']) {
      assert.deepEqual(memory.search(query, vector)[0]?.event, edit);
    }
    assert.equal(memory.search('ticket0')[0]?.event.origin, 'import');
  } finally {
    memory.close();
  }
  const file = join(dataDir, 'memory.sqlite');
  verify(file, active, mutations);
  console.log('PASS', {
    active: active.size,
    dbMiB: mib(statSync(file).size),
    peakRssMiB: peakRssMiB(),
  });
}

console.log({
  node: process.version,
  sqlite: process.versions.sqlite,
  arch: process.arch,
  count,
  dimensions,
  queries,
});
mkdirSync('.scratch', { recursive: true, mode: 0o700 });
const dataDir = mkdtempSync('.scratch/benchmark-');
try {
  await benchmark(dataDir);
} finally {
  rmSync(dataDir, { recursive: true, force: true });
}
