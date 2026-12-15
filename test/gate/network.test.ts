import { test } from 'node:test';
import assert from 'node:assert/strict';
import { publicAddress, publicIp, webUrl } from '../../src/gate/network.ts';
import { postedUrls, replyUrls } from '../../src/shared/links.ts';

test('public destinations exclude private, mapped, carrier and reserved space', async () => {
  for (const address of [
    '127.0.0.1',
    '0.0.0.0',
    '169.254.169.254',
    '10.1.1.1',
    '100.64.0.1',
    '192.168.1.20',
    '172.16.1.1',
    '192.0.2.10',
    '224.0.0.1',
    '::1',
    '::',
    '::ffff:192.168.1.1',
    '64:ff9b::7f00:1',
    'fc00::',
    'fe80::1',
    '2001:db8::1',
    '2002:7f00:1::',
    'ff02::1',
    'not-an-ip',
  ])
    assert.equal(publicAddress(address), false, address);
  for (const input of [
    'file:///bad',
    'http://2130706433',
    'http://0x7f000001/',
    'http://[::1]',
    'http://localhost.',
    'http://service.internal/',
    'http://name:secret@example.org/',
    'https://example.org:453/foo',
    'https://example.org\\@elsewhere.org',
    'https://example.org/\n',
  ]) {
    assert.throws(() => webUrl(input), input);
  }
  const url = webUrl('https://example.org/index?q=1');
  await assert.rejects(
    publicIp(url, async () => ['93.184.216.34', '::1']),
    /public address/,
  );
  assert.equal(
    await publicIp(url, async (host) => {
      assert.equal(host, 'example.org');
      return ['93.184.216.34'];
    }),
    '93.184.216.34',
  );
  assert.equal(publicAddress('2606:4700:4700::1111'), true);
});
test('exact links are extracted without granting a different query or a fuzzy domain', () => {
  const link = 'https://example.org/a?token=x&view=1#foo';
  assert.deepEqual(postedUrls(`See (${link}) or ${link}. Also example.org`), [link]);
  assert.deepEqual(replyUrls(`[source](${link})`), [link]);
  for (const text of [
    '//example.org',
    'example.cloud/page',
    'https://good.org and example.com',
    'ftp://example.org',
    'file:///etc/hosts',
    'http://',
    'www.foo.com',
    'https://foo.com\u200B.test',
    'javascript:alert(1)',
  ])
    assert.equal(replyUrls(text), undefined, text);
  assert.deepEqual(replyUrls('Release Friday at 3.30 pm.'), []);
});
