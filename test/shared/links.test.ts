import { test } from 'node:test';
import assert from 'node:assert/strict';
import { citationSnippet, maskLinks, postedUrls, replyUrls } from '../../src/shared/links.ts';

const link = 'https://example.org/a?token=x&view=1#foo';

test('ordinary chat with formatting marks and backslashes is accepted', () => {
  for (const text of [
    'می\u200Cخواهم فردا بیایم.', // Persian ZWNJ
    '\u200Fسلام\u200F و \u200Eok\u200E', // RTL/LTR marks
    'مرحبا\u061C بالجميع', // Arabic letter mark
    'Family 👨\u200D👩\u200D👧 trip', // ZWJ emoji
    'Go 🏴\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}!', // tag sequence flag
    '\uFEFFsoft\u00ADhyphen and \u2067isolate\u2069',
    '¯\\_(ツ)_/¯ and \\o/',
    'Path C:\\Users\\shared\\notes.txt and a \\n escape',
    'Data: Monday. Tel: ask Sam.',
  ])
    assert.deepEqual(replyUrls(text), [], JSON.stringify(text));
  assert.deepEqual(replyUrls(`لینک\u200Cها: ${link} \u200F`), [link]);
  assert.deepEqual(replyUrls(`👨\u200D👩\u200D👧 [source](${link}) ¯\\_(ツ)_/¯`), [link]);
});

test('disguised or hidden links are rejected in any reading', () => {
  for (const text of [
    `${link}\u200B`,
    `\u200F${link}`,
    `${link}\u202E`,
    'https://example.org/a\u200Bb',
    'https://example.org\\@elsewhere.org',
    'https://example.org/a\\b',
    'https:\\\\example.org/a',
    '\\\\example.org\\share',
    'https://example.org/a\uFF3C@evil.com',
    'ｈｔｔｐｓ：／／example.org/a',
    'see ｅｘａｍｐｌｅ．ｃｏｍ',
    'see example\u3002com',
    'see example.\u200Bcom',
    'evil\u200Bhttps://example.org',
    'https://example.org/a\u0007',
    'java\u200Bscript:alert(1)',
    'ｍａｉｌｔｏ：a',
    'https://example.org\u2024com',
    'mailto:sam@example.org',
    'sam@example.org',
    'tel:+442000000000',
    'data:text/html,x',
    '192.168.1.1',
    'x \u202Emoc.elpmaxe//:sptth',
  ])
    assert.equal(replyUrls(text), undefined, JSON.stringify(text));
});

test('postedUrls keeps exact literal grants', () => {
  assert.deepEqual(postedUrls(`(${link}) ${link}. example.org`), [link]);
  assert.deepEqual(postedUrls('ftp://example.org mailto:a@example.org'), []);
});

test('a partial link cannot grant a prefix, resolve a reference or disclose its suffix', () => {
  for (const url of [
    'https://example.org/Q4–report.pdf?sig=CANARY',
    'https://example.org/report…?sig=CANARY',
    'https://example.org/page?name=a—b&sig=CANARY',
    'https://example.org/folder)report?sig=CANARY',
    'https://example.org%2Eexample.org/file?sig=CANARY',
  ]) {
    const text = `Read ${url} or ${link}.`;
    assert.deepEqual(postedUrls(text), [link], url);
    assert.equal(replyUrls(text), undefined, url);
    const seen: string[] = [];
    assert.equal(
      maskLinks(text, (raw) => '[u' + seen.push(raw) + ']'),
      'Read [link] or [u1].',
      url,
    );
    assert.deepEqual(seen, [link]);
    assert.doesNotMatch(citationSnippet(text), /CANARY/);
  }
  assert.equal(maskLinks('example.org/Q4–report.pdf?sig=CANARY'), '[link]');
  assert.deepEqual(postedUrls('See (https://example.org/file%20name.pdf).'), [
    'https://example.org/file%20name.pdf',
  ]);
});

test('citation snippets redact every link-like span', () => {
  assert.equal(
    citationSnippet(`See ${link}\nand  example.cloud/page, www.foo.com or sam@example.org`),
    'See [link] and [link], [link] or [link]',
  );
  for (const [text, want] of [
    ['Ping 192.168.1.1 or //example.org/x', 'Ping [link] or [link]'],
    ['javascript:alert(1) mailto:a@b.co tel:+4420', '[link] [link] [link]'],
    ['https:\\\\evil.example/x then ok', '[link] then ok'],
    ['see ｅｘａｍｐｌｅ．ｃｏｍ now', 'see [link] now'],
    ['see example\u3002com now', 'see [link] now'],
    ['see exa\u200Bmple.\u200Bcom now', 'see [link] now'],
    [
      'می\u200Cخواهم 👨\u200D👩\u200D👧 ¯\\_(ツ)_/¯',
      'می\u200Cخواهم 👨\u200D👩\u200D👧 ¯\\_(ツ)_/¯',
    ],
    ['x \u202Ereversed', 'x reversed'],
    ['Release Friday at 3.30 pm.', 'Release Friday at 3.30 pm.'],
  ] as [string, string][])
    assert.equal(citationSnippet(text), want, JSON.stringify(text));
  for (const text of ['x', 'ab ' + link, 'foo.commentary', 'evil\u200Bhttps://example.org']) {
    const snippet = citationSnippet(text);
    assert.deepEqual(replyUrls(snippet), [], JSON.stringify(text));
  }
});
