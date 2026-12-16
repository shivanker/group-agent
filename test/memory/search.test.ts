import assert from 'node:assert/strict';
import { test } from 'node:test';
import { event, fixture, pdf } from './fixtures.ts';

test('FTS indexes the text and each attachment with stable chronological neighbors', (t) => {
  const { db, open } = fixture(t);
  db.ingest(event(3, { text: 'follows' }));
  db.ingest(event(2, { text: 'Café', attachments: [pdf, { ...pdf, handle: 'q'.repeat(24) }] }));
  db.ingest(event(1, { text: 'precedes' }));
  db.ingest(event(4, { text: 'more' }));
  const a = db.claim()!;
  const b = db.claim()!;
  db.enrich(b, 'Friday', 'page 2');
  db.finish(b);
  db.enrich(a, 'Release', 'page 1');
  db.finish(a);
  const resumed = open();
  for (const query of ['cafe', 'friday', '"release": * NOT /', 'body:release']) {
    const hits = resumed.search(query);
    assert.deepEqual(
      hits.map((p) => p.event.messageId),
      ['m2', 'm1', 'm3'],
    );
    assert.deepEqual(
      hits[0]?.derived.map((d) => d.path),
      ['page 1', 'page 2'],
    );
  }
  assert.deepEqual(resumed.search('"*()!!'), []);
  assert.deepEqual(resumed.search('release', undefined, 0), []);
  assert.equal(resumed.search('release', undefined, 1).length, 1);
  assert.deepEqual(
    resumed.recent(2).map((p) => p.event.messageId),
    ['m4', 'm3'],
  );
});

test('hybrid retrieval fuses lexical and cosine hits and ignores incompatible embeddings', (t) => {
  const { db, open } = fixture(t, { embeddings: true });
  for (const [i, text, vector] of [
    [1, 'release', [3, 2]],
    [2, 'other', [1, 0, 0]],
    [3, 'release', [-1, 0]],
    [4, 'launch', [1, 0]],
  ] as const) {
    db.ingest(event(i, { text }));
    const job = db.claim()!;
    assert.throws(() => db.setEmbedding(job, [0, NaN]), /embedding/);
    db.setEmbedding(job, [...vector]);
    db.finish(job);
  }
  const resumed = open();
  assert.equal(resumed.search('', [50, 0])[0]?.event.messageId, 'm4');
  assert.deepEqual(
    resumed
      .search('release', [50, 0], 4)
      .slice(0, 2)
      .map((p) => p.event.messageId),
    ['m1', 'm3'],
  );
  assert.deepEqual(resumed.search('missing', [0, 0]), []);
  assert.deepEqual(resumed.search('', [0, 0, 0, 1]), []);
});

test('edits and deletes atomically retire stale lexical, derived and semantic hits', (t) => {
  const { db, open } = fixture(t, { embeddings: true });
  db.ingest(event(1, { text: 'original', attachments: [pdf] }));
  const job = db.claim()!;
  db.enrich(job, 'transcript', 'speech');
  db.finish(job);
  const embed = db.claim()!;
  db.setEmbedding(embed, [1, 0]);
  db.ingest(event(2, { kind: 'edit', messageId: 'm1', text: 'revised' }));
  db.setEmbedding(embed, [0, 1]);
  db.finish(embed);
  assert.deepEqual(db.search('original transcript', [1, 0]), []);
  assert.deepEqual(db.search('', [0, 1]), []);
  assert.deepEqual(db.search('revised')[0]?.derived, []);
  const active = db.claim()!;
  db.setEmbedding(active, [0, 1]);
  db.finish(active);
  db.ingest(event(3, { kind: 'delete', messageId: 'm1' }));
  assert.deepEqual(open().search('original transcript revised', [0, 1]), []);
});

test('ties use message ID order and neighbors never include tombstones', (t) => {
  const { db } = fixture(t);
  for (const i of [1, 4, 3, 2])
    db.ingest(event(i, { timestamp: 1, text: i === 2 ? 'match' : 'context' }));
  db.ingest(event(6, { kind: 'delete', messageId: 'm3' }));
  assert.deepEqual(
    db.search('match').map((p) => p.event.messageId),
    ['m2', 'm1', 'm4'],
  );
  assert.deepEqual(
    db.recent(20).map((p) => p.event.messageId),
    ['m4', 'm2', 'm1'],
  );
});

test('switching embedding models never compares vectors from different spaces', (t) => {
  const { db, open, options } = fixture(t, { embeddings: true, embeddingModel: 'first' });
  db.ingest(event(1, { text: 'release' }));
  const job = db.claim()!;
  db.setEmbedding(job, [1, 0]);
  db.finish(job);
  options.embeddingModel = 'second';
  const next = open();
  assert.deepEqual(next.search('unrelated', [1, 0]), []);
  assert.equal(next.search('release', [1, 0])[0]?.event.messageId, 'm1');
});

test('a lookup keeps to a period and a named sender, and a period can be read in order', (t) => {
  const { db } = fixture(t, { embeddings: true });
  for (const [i, senderId, vector] of [
    [1, 'alex', [1, 0]],
    [2, 'sam', [1, 0]],
    [3, 'alex', [1, 0]],
    [4, 'sam', [0, 1]],
  ] as const) {
    db.ingest(event(i, { text: 'release ' + i, senderId }));
    const job = db.claim()!;
    db.setEmbedding(job, [...vector]);
    db.finish(job);
  }
  db.setName('alex', 'Álex Río');
  db.setName('sam', 'Sam');
  const ids = (items: { event: { messageId: string } }[]) => items.map((p) => p.event.messageId);
  assert.deepEqual(db.span(), { messages: 4, first: 1000, last: 4000 });

  // Both the words and the vectors keep to the period. Neighbors still give context.
  assert.deepEqual(ids(db.search('release', [1, 0], 1, { from: 2000, to: 3000 })), ['m3']);
  assert.deepEqual(ids(db.search('', [1, 0], 4, { from: 2000, to: 2000 })), ['m2', 'm1', 'm3']);
  // A name matches in any case, also beyond ASCII, and an unknown name finds nothing.
  assert.deepEqual(ids(db.search('release', undefined, 2, { sender: 'ÁLEX' })), ['m3', 'm1']);
  assert.deepEqual(db.search('release', [1, 0], 4, { sender: 'nobody' }), []);
  // An excluded message is neither a hit nor a neighbor.
  assert.ok(!ids(db.search('release', [1, 0], 4, { exclude: 'm3' })).includes('m3'));

  assert.deepEqual(ids(db.between({ from: 2000 }, 2)), ['m2', 'm3']);
  assert.deepEqual(ids(db.between({ to: 3999, sender: 'sam' }, 9)), ['m2']);
  assert.deepEqual(db.between({}, 0), []);
  db.ingest(event(5, { kind: 'delete', messageId: 'm2' }));
  assert.deepEqual(ids(db.between({}, 9)), ['m1', 'm3', 'm4']);
  assert.equal(db.span().messages, 3);
});
