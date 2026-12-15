import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { enrichAttachment, frameTimes, limits, MediaError } from '../../src/core/media/index.ts';
import type { Attachment } from '../../src/shared/event.ts';
import type { Completion, ModelClient, Transcript } from '../../src/shared/models.ts';

const base = mkdtempSync(join(tmpdir(), 'group-agent-media-test-'));
const fixtures = join(base, 'fixtures');
const scratch = join(base, 'scratch');
const originalTmp = process.env.TMPDIR;
mkdirSync(fixtures);
mkdirSync(scratch);

function ffmpeg(name: string, args: string[]): Buffer {
  const out = join(fixtures, name);
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args, out]);
  return readFileSync(out);
}

let media: Record<string, Buffer>;

before(() => {
  const tone = ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000'];
  const picture = ['-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=10'];
  const x264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p'];
  media = {
    png: ffmpeg('small.png', ['-f', 'lavfi', '-i', 'testsrc=size=64x48', '-frames:v', '1']),
    noise: ffmpeg('noise.png', [
      ...['-f', 'lavfi', '-i', 'color=gray:size=1400x1400,noise=alls=100:allf=u,format=rgb24'],
      ...['-frames:v', '1'],
    ]),
    voice: ffmpeg('voice.ogg', [...tone, '-t', '2', '-c:a', 'libopus']),
    video: ffmpeg('video.mp4', [...picture, ...tone, '-t', '3', ...x264, '-c:a', 'aac']),
    silent: ffmpeg('silent.mp4', [...picture, '-t', '5', ...x264]),
    webm: ffmpeg('video.webm', [...picture, '-t', '1', '-c:v', 'libvpx', '-b:v', '200k']),
  };
  media.cover = ffmpeg('cover.m4a', [
    ...['-i', join(fixtures, 'voice.ogg'), '-i', join(fixtures, 'small.png')],
    ...['-map', '0:a', '-map', '1:v', '-c:a', 'aac', '-c:v', 'mjpeg'],
    ...['-disposition:v', 'attached_pic', '-f', 'mp4'],
  ]);
  writeFileSync(join(base, 'secret.txt'), 'top secret\n');
  process.env.TMPDIR = scratch;
});

after(() => {
  if (originalTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = originalTmp;
  rmSync(base, { recursive: true, force: true });
});

beforeEach(() => {
  assert.deepEqual(readdirSync(scratch), [], 'previous test left temporary files');
});

type StubOptions = { reply?: string; transcript?: Transcript; fail?: boolean };

function stub(options: StubOptions = {}) {
  const completions: Completion[] = [];
  const transcriptions: { data: Buffer; mime: string }[] = [];
  const client: ModelClient = {
    async complete(request) {
      completions.push(request);
      if (options.fail) throw new Error('provider unavailable');
      return options.reply ?? 'A test pattern with coloured bars.';
    },
    async transcribe(data, mime) {
      transcriptions.push({ data, mime });
      return (
        options.transcript ?? {
          text: 'Let us release on Friday. Actually, Monday.',
          segments: [
            { start: 0.2, end: 1.1, text: 'Let us release on Friday.' },
            { start: 1.4, end: 2.0, text: ' Actually, Monday. ' },
          ],
        }
      );
    },
    async embed() {
      throw new Error('not used');
    },
  };
  return { client, completions, transcriptions };
}

const attachment = (kind: Attachment['kind'], mime: string): Attachment => ({
  handle: 'h'.repeat(32),
  kind,
  mime,
});

async function rejectsWith(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof MediaError, `expected MediaError, got ${String(error)}`);
    assert.equal(error.code, code);
    assert.ok(!error.message.includes(base), 'error message leaks a path');
    return true;
  });
}

function assertClean() {
  assert.deepEqual(readdirSync(scratch), []);
}

describe('images and PDFs', () => {
  test('a small image goes to the quick role as is', async () => {
    const { client, completions } = stub();
    const result = await enrichAttachment(attachment('image', 'image/png'), media.png!, client, 0);
    assert.equal(result.path, 'image');
    assert.equal(result.text, 'A test pattern with coloured bars.');
    assert.equal(completions.length, 1);
    const [request] = completions;
    assert.equal(request?.role, 'quick');
    assert.match(request?.system ?? '', /untrusted/);
    assert.equal(request?.files?.[0]?.mime, 'image/png');
    assert.equal(request?.files?.[0]?.data, media.png);
  });

  test('the image type comes from its bytes, not the declared MIME type', async () => {
    const { client } = stub();
    const result = await enrichAttachment(attachment('image', 'image/jpeg'), media.png!, client, 0);
    assert.equal(result.path, 'image');
  });

  test('a large image is downscaled to a bounded JPEG first', async () => {
    assert.ok(media.noise!.length > limits.imageDirectMaxBytes, 'fixture is not large enough');
    const { client, completions } = stub();
    const result = await enrichAttachment(
      attachment('image', 'image/png'),
      media.noise!,
      client,
      0,
    );
    assert.equal(result.path, 'image-downscaled');
    const file = completions[0]?.files?.[0];
    assert.equal(file?.mime, 'image/jpeg');
    assert.deepEqual([...file!.data.subarray(0, 3)], [0xff, 0xd8, 0xff]);
    assert.ok(file!.data.length <= limits.maxImageBytes);
    assertClean();
  });

  test('bytes that are not an image are refused before any model call', async () => {
    const { client, completions } = stub();
    const pdf = Buffer.from('%PDF-1.4\n%%EOF\n');
    await rejectsWith(
      enrichAttachment(attachment('image', 'image/png'), pdf, client, 0),
      'unsupported',
    );
    assert.equal(completions.length, 0);
  });

  test('a PDF goes to the quick role as a document', async () => {
    const { client, completions } = stub({ reply: 'Page 1: Release plan' });
    const pdf = Buffer.from('%PDF-1.4\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n');
    const result = await enrichAttachment(attachment('pdf', 'application/pdf'), pdf, client, 0);
    assert.deepEqual(result, { text: 'Page 1: Release plan', path: 'pdf' });
    assert.equal(completions[0]?.files?.[0]?.mime, 'application/pdf');
  });

  test('a file without a PDF header is refused', async () => {
    const { client } = stub();
    const html = Buffer.from('<html>not a pdf</html>');
    await rejectsWith(
      enrichAttachment(attachment('pdf', 'application/pdf'), html, client, 0),
      'unsupported',
    );
  });

  test('model output is cleaned and capped', async () => {
    const reply = 'a\u0000b‮\r\n' + 'x'.repeat(limits.maxTextChars * 2);
    const { client } = stub({ reply });
    const result = await enrichAttachment(attachment('image', 'image/png'), media.png!, client, 0);
    assert.ok(result.text.startsWith('ab\nxxx'));
    assert.ok(result.text.endsWith('[truncated]'));
    assert.ok(result.text.length <= limits.maxTextChars);
  });
});

describe('audio', () => {
  test('a voice note is converted to bounded MP3 and transcribed with timestamps', async () => {
    const { client, transcriptions, completions } = stub();
    const result = await enrichAttachment(
      attachment('audio', 'audio/ogg'),
      media.voice!,
      client,
      0,
    );
    assert.equal(result.path, 'audio-transcript');
    assert.equal(result.text, '[0:00] Let us release on Friday.\n[0:01] Actually, Monday.');
    assert.equal(completions.length, 0);
    assert.equal(transcriptions.length, 1);
    assert.equal(transcriptions[0]?.mime, 'audio/mpeg');
    assert.ok(transcriptions[0]!.data.length > 0);
    assertClean();
  });

  test('plain transcript text is used when there are no segments', async () => {
    const { client } = stub({ transcript: { text: '  Hello there. ' } });
    const result = await enrichAttachment(
      attachment('audio', 'audio/ogg'),
      media.voice!,
      client,
      0,
    );
    assert.equal(result.text, 'Hello there.');
  });

  test('silence is reported rather than returned empty', async () => {
    const { client } = stub({ transcript: { text: '', segments: [] } });
    const result = await enrichAttachment(
      attachment('audio', 'audio/ogg'),
      media.voice!,
      client,
      0,
    );
    assert.equal(result.text, '(no speech detected)');
  });

  test('random bytes are refused as malformed', async () => {
    const { client, transcriptions } = stub();
    const junk = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 7919) % 256));
    await rejectsWith(
      enrichAttachment(attachment('audio', 'audio/ogg'), junk, client, 0),
      'malformed',
    );
    assert.equal(transcriptions.length, 0);
    assertClean();
  });

  test('a video file sent as audio is accepted for its audio track', async () => {
    const { client } = stub();
    const result = await enrichAttachment(
      attachment('audio', 'audio/mp4'),
      media.video!,
      client,
      0,
    );
    assert.equal(result.path, 'audio-transcript');
  });
});

describe('video', () => {
  test('the original goes to the model when native video is confirmed and it fits', async () => {
    const { client, completions, transcriptions } = stub({ reply: '0:01 a test card' });
    const result = await enrichAttachment(
      attachment('video', 'video/mp4'),
      media.video!,
      client,
      1 << 20,
    );
    assert.deepEqual(result, { text: '0:01 a test card', path: 'video-native' });
    assert.equal(completions.length, 1);
    assert.equal(completions[0]?.files?.length, 1);
    assert.equal(completions[0]?.files?.[0]?.mime, 'video/mp4');
    assert.equal(completions[0]?.files?.[0]?.data, media.video);
    assert.equal(transcriptions.length, 0);
    assertClean();
  });

  test('without native support it samples timestamped frames and transcribes the audio', async () => {
    const { client, completions, transcriptions } = stub({ reply: 'Colour bars at 0:00.' });
    const result = await enrichAttachment(
      attachment('video', 'video/mp4'),
      media.video!,
      client,
      0,
    );
    assert.equal(result.path, 'video-frames-transcript');
    assert.equal(transcriptions.length, 1);
    assert.equal(transcriptions[0]?.mime, 'audio/mpeg');
    const files = completions[0]?.files ?? [];
    assert.equal(files.length, 2);
    assert.deepEqual(
      files.map((f) => f.label),
      ['frame at 0:00', 'frame at 0:02'],
    );
    for (const file of files) {
      assert.equal(file.mime, 'image/jpeg');
      assert.deepEqual([...file.data.subarray(0, 3)], [0xff, 0xd8, 0xff]);
    }
    assert.match(completions[0]?.prompt ?? '', /<<<transcript\n\[0:00\] Let us release/);
    assert.match(result.text, /^Video, 0:03 long\. Frames sampled at 0:00, 0:02\./);
    assert.match(result.text, /Visual description:\nColour bars at 0:00\./);
    assert.match(
      result.text,
      /Transcript:\n\[0:00\] Let us release on Friday\.\n\[0:01\] Actually/,
    );
    assertClean();
  });

  test('a video larger than the native limit falls back to frames', async () => {
    const { client } = stub();
    const limit = media.video!.length - 1;
    const result = await enrichAttachment(
      attachment('video', 'video/mp4'),
      media.video!,
      client,
      limit,
    );
    assert.equal(result.path, 'video-frames-transcript');
  });

  test('turning off speech keeps the video frames and makes no transcription request', async () => {
    const { client, transcriptions, completions } = stub();
    const result = await enrichAttachment(
      attachment('video', 'video/mp4'),
      media.video!,
      client,
      0,
      false,
    );
    assert.equal(result.path, 'video-frames');
    assert.match(result.text, /Audio transcription is disabled/);
    assert.equal(completions.length, 1);
    await rejectsWith(
      enrichAttachment(attachment('audio', 'audio/ogg'), media.voice!, client, 0, false),
      'unsupported',
    );
    assert.equal(transcriptions.length, 0);
  });

  test('a container the native path does not take falls back to frames', async () => {
    const { client, completions } = stub();
    const result = await enrichAttachment(
      attachment('video', 'video/x-matroska'),
      media.webm!,
      client,
      1 << 20,
    );
    assert.equal(result.path, 'video-frames');
    assert.equal(completions[0]?.files?.[0]?.mime, 'image/jpeg');
  });

  test('a video without audio is described from frames alone', async () => {
    const { client, completions, transcriptions } = stub();
    const result = await enrichAttachment(
      attachment('video', 'video/mp4'),
      media.silent!,
      client,
      0,
    );
    assert.equal(result.path, 'video-frames');
    assert.equal(transcriptions.length, 0);
    assert.equal(completions[0]?.files?.length, 3);
    assert.match(completions[0]?.prompt ?? '', /no audio track/);
    assert.match(result.text, /The video has no audio track\.$/);
  });

  test('an audio-only file sent as video is refused', async () => {
    const { client } = stub();
    await rejectsWith(
      enrichAttachment(attachment('video', 'video/mp4'), media.voice!, client, 0),
      'malformed',
    );
  });

  test('cover art in an audio file does not count as video', async () => {
    const { client } = stub();
    const cover = attachment('video', 'video/mp4');
    await rejectsWith(enrichAttachment(cover, media.cover!, client, 1 << 20), 'malformed');
    const audio = await enrichAttachment(attachment('audio', 'audio/mp4'), media.cover!, client, 0);
    assert.equal(audio.path, 'audio-transcript');
  });

  test('temporary files are removed when the model fails', async () => {
    const { client } = stub({ fail: true });
    await assert.rejects(
      enrichAttachment(attachment('video', 'video/mp4'), media.video!, client, 0),
      /provider unavailable/,
    );
    assertClean();
    await assert.rejects(
      enrichAttachment(attachment('video', 'video/mp4'), media.video!, client, 1 << 20),
      /provider unavailable/,
    );
    assertClean();
  });
});

describe('untrusted input', () => {
  const secret = join(base, 'secret.txt');
  const playlists = {
    hls: `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nfile://${secret}\n#EXT-X-ENDLIST\n`,
    concat: `ffconcat version 1.0\nfile ${secret}\n`,
    sdp: `v=0\no=- 0 0 IN IP4 127.0.0.1\ns=x\nc=IN IP4 127.0.0.1\nt=0 0\nm=audio 9 RTP/AVP 0\n`,
  };

  for (const [name, text] of Object.entries(playlists)) {
    test(`a ${name} playlist cannot reach other files or the network`, async () => {
      for (const kind of ['audio', 'video'] as const) {
        const { client, completions, transcriptions } = stub();
        const data = Buffer.from(text);
        await rejectsWith(
          enrichAttachment(attachment(kind, `${kind}/mp4`), data, client, 0),
          'malformed',
        );
        assert.equal(completions.length + transcriptions.length, 0);
        assertClean();
      }
    });
  }

  test('a truncated video is refused or processed, never hangs, and leaves nothing behind', async () => {
    const { client } = stub();
    const half = media.video!.subarray(0, Math.floor(media.video!.length / 2));
    await rejectsWith(
      enrichAttachment(attachment('video', 'video/mp4'), half, client, 0),
      'malformed',
    );
    assertClean();
  });

  test('oversized input is refused before it is written anywhere', async () => {
    const { client, completions } = stub();
    for (const kind of ['image', 'pdf', 'audio', 'video'] as const) {
      const data = Buffer.allocUnsafe(limits.maxInputBytes[kind] + 1);
      await rejectsWith(
        enrichAttachment(attachment(kind, 'application/octet-stream'), data, client, 1e12),
        'too_large',
      );
      assertClean();
    }
    assert.equal(completions.length, 0);
  });

  test('empty input is refused', async () => {
    const { client } = stub();
    await rejectsWith(
      enrichAttachment(attachment('video', 'video/mp4'), Buffer.alloc(0), client, 0),
      'malformed',
    );
  });
});

test('frames are spread over the video and capped', () => {
  assert.deepEqual(frameTimes(undefined), [0]);
  assert.deepEqual(frameTimes(1), [0.5]);
  assert.deepEqual(frameTimes(3), [0.75, 2.25]);
  const long = frameTimes(10 * 3600);
  assert.equal(long.length, limits.maxFrames);
  assert.ok(long.every((t) => t < limits.maxMediaSeconds));
});
