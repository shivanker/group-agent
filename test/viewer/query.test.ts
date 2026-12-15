import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BadRequest,
  buildWhere,
  likeContains,
  parseFilters,
  parsePage,
} from '../../src/viewer/query.ts';

const params = (query: string) => new URLSearchParams(query);

test('parses filters into bound parameters only', () => {
  const filters = parseFilters(
    params(
      'q=  fetch  blocked &component=gate&component=gate&decision=blocked&provider=&provider=x',
    ),
  );
  assert.deepEqual(filters.terms, ['fetch', 'blocked']);
  assert.deepEqual(filters.components, ['gate']);
  assert.deepEqual(filters.providers, [null, 'x']);
  const where = buildWhere(filters, { before: 10, after: null });
  assert.doesNotMatch(where.sql, /fetch|blocked'|gate'|x'/);
  assert.match(where.sql, /"provider" IN \(\?\) OR "provider" IS NULL/);
  assert.match(where.sql, /"id" < \?$/);
  assert.equal(where.params.filter((p) => p === '%fetch%').length, 10);
  assert.equal(where.params.at(-1), 10);
  assert.deepEqual(buildWhere(parseFilters(params(''))), { sql: '', params: [] });
});

test('escapes LIKE wildcards', () => {
  assert.equal(likeContains('100%_a\\b'), '%100\\%\\_a\\\\b%');
});

test('rejects malformed or unbounded input', () => {
  const bad = [
    'q=a&q=b',
    'from=1.5',
    'to=-1',
    'from=1e3',
    'from=9999999999999999',
    'component=Gate',
    `destination=${'d'.repeat(201)}`,
    `trace=${'t'.repeat(201)}`,
    Array.from({ length: 17 }, (_, i) => `provider=p${i}`).join('&'),
  ];
  for (const query of bad) assert.throws(() => parseFilters(params(query)), BadRequest, query);
  for (const query of ['limit=201', 'limit=0', 'before=1&after=1'])
    assert.throws(() => parsePage(params(query)), BadRequest, query);
  assert.deepEqual(parsePage(params('')), { before: null, after: null, limit: 100 });
});
