import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import {
  enrichAttachment,
  frameCount,
  limits,
  MediaError,
  thin,
} from '../../src/core/media/index.ts';
import type { Attachment } from '../../src/shared/event.ts';
import { maxCallTimeoutMs, maxPrompt } from '../../src/shared/gateway.ts';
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
    talk: ffmpeg('talk.mp4', [
      ...['-f', 'lavfi', '-i', 'testsrc=size=64x48:rate=4'],
      ...[...tone, '-t', '20', ...x264, '-c:a', 'aac'],
    ]),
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

// Replies are given in order, and the last one is repeated.
type StubOptions = { reply?: string | string[]; transcript?: Transcript; fail?: boolean };

function stub(options: StubOptions = {}) {
  const completions: Completion[] = [];
  const transcriptions: { data: Buffer; mime: string }[] = [];
  const client: ModelClient = {
    async complete(request) {
      completions.push(request);
      if (options.fail) throw new Error('provider unavailable');
      const replies = [options.reply ?? 'A test pattern with coloured bars.'].flat();
      return replies[Math.min(completions.length, replies.length) - 1]!;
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

  test('a long transcript is kept whole', async () => {
    const segments = Array.from({ length: 5000 }, (_, i) => ({
      start: i,
      end: i + 1,
      text: `Sentence number ${i}.`,
    }));
    const { client } = stub({ transcript: { text: '', segments } });
    const voice = attachment('audio', 'audio/ogg');
    const result = await enrichAttachment(voice, media.voice!, client, 0);
    assert.equal(result.text.split('\n').length, 5000);
    assert.ok(result.text.endsWith('[1:23:19] Sentence number 4999.'));

    const plain = 'word '.repeat(20_000).trim();
    const { client: other } = stub({ transcript: { text: plain } });
    assert.equal((await enrichAttachment(voice, media.voice!, other, 0)).text, plain);
  });

  test('the longest recording fits the output cap and the provider', async () => {
    const { client, transcriptions } = stub();
    await enrichAttachment(attachment('audio', 'audio/mp4'), media.talk!, client, 0);
    const longest = (transcriptions[0]!.data.length / 20) * limits.maxMediaSeconds;
    assert.equal(limits.maxMediaSeconds, 3600);
    assert.ok(longest > 14_000_000, 'the whole clip was converted');
    assert.ok(longest < limits.maxAudioBytes);
    assert.ok(limits.maxAudioBytes < 25_000_000);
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
    // Too short for a choice: these frames are already half a second apart.
    assert.equal(completions.length, 1);
    const files = completions[0]?.files ?? [];
    assert.equal(files.length, 6);
    assert.equal(files[0]?.label, 'frame at 0:00');
    assert.equal(files[5]?.label, 'frame at 0:02');
    for (const file of files) {
      assert.equal(file.mime, 'image/jpeg');
      assert.deepEqual([...file.data.subarray(0, 3)], [0xff, 0xd8, 0xff]);
    }
    assert.match(completions[0]?.prompt ?? '', /<<<transcript\n\[0:00\] Let us release/);
    assert.match(result.text, /^Video, 0:03 long\. Described from 6 frames, about 0\.5 s apart\./);
    assert.match(result.text, /Visual description:\nColour bars at 0:00\./);
    assert.match(
      result.text,
      /Transcript:\n\[0:00\] Let us release on Friday\.\n\[0:01\] Actually/,
    );
    assertClean();
  });

  test('the model sees a few frames and picks how many describe the video', async () => {
    const { client, completions } = stub({
      reply: ['```json\n{"seconds_per_frame":1.25}\n```', 'A counter runs.'],
    });
    const result = await enrichAttachment(attachment('video', 'video/mp4'), media.talk!, client, 0);
    const [look, describing] = completions;
    assert.equal(completions.length, 2);
    assert.equal(look?.role, 'quick');
    assert.match(look?.system ?? '', /untrusted/);
    assert.equal(look?.files?.length, 8);
    assert.match(look?.prompt ?? '', /8 frames, about 2\.5 s apart, of a video \(length 0:20\)/);
    assert.match(look?.prompt ?? '', /from 0\.5 to 2\.5,/);
    assert.match(look?.prompt ?? '', /<<<transcript\n\[0:00\] Let us release/);
    assert.equal(describing?.role, 'quick');
    assert.equal(describing?.files?.length, 16);
    assert.equal(describing?.files?.[15]?.label, 'frame at 0:19');
    assert.equal(describing?.timeoutMs, maxCallTimeoutMs);
    assert.match(result.text, /^Video, 0:20 long\. Described from 16 frames, about 1\.3 s apart\./);
    assert.match(result.text, /Visual description:\nA counter runs\./);
    assertClean();
  });

  test('a choice that cannot be read gives an even spread of 32 frames', async () => {
    const unreadable = ['Many frames, please.', '{"seconds_per_frame":0}'];
    await Promise.all(
      unreadable.map(async (reply) => {
        const { client, completions } = stub({ reply: [reply, 'A counter runs.'] });
        const video = attachment('video', 'video/mp4');
        await enrichAttachment(video, media.talk!, client, 0, false);
        assert.equal(completions[1]?.files?.length, 32);
      }),
    );
  });

  test('a provider error during the first look is thrown, so that the job is retried', async () => {
    const { client, completions } = stub({ fail: true });
    await assert.rejects(
      enrichAttachment(attachment('video', 'video/mp4'), media.talk!, client, 0),
      /provider unavailable/,
    );
    assert.equal(completions.length, 1);
    assertClean();
  });

  test('speech in a video is kept whole, and only its prompt and description are capped', async () => {
    const speech = 'word '.repeat(80_000).trim();
    const { client, completions } = stub({
      reply: 'x'.repeat(limits.maxTextChars * 2),
      transcript: { text: speech },
    });
    const result = await enrichAttachment(
      attachment('video', 'video/mp4'),
      media.video!,
      client,
      0,
    );
    assert.ok(completions[0]!.prompt.length < maxPrompt);
    assert.match(completions[0]!.prompt, /\[truncated\]\ntranscript>>>$/);
    const [before, after] = result.text.split('\n\nTranscript:\n');
    assert.equal(after, speech);
    assert.ok(before!.endsWith('[truncated]'));
    assert.ok(before!.length > 12_000 && before!.length < 12_200);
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
    const { client, completions, transcriptions } = stub({
      reply: ['{"seconds_per_frame":60}', 'A test pattern.'],
    });
    const result = await enrichAttachment(
      attachment('video', 'video/mp4'),
      media.silent!,
      client,
      0,
    );
    assert.equal(result.path, 'video-frames');
    assert.equal(transcriptions.length, 0);
    // Never fewer frames than the first look.
    assert.equal(completions[1]?.files?.length, 8);
    assert.match(completions[1]?.prompt ?? '', /no audio track/);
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

test('the number of frames follows the choice within its bounds', () => {
  assert.equal(frameCount(600, 5), 120);
  assert.equal(frameCount(3600, 1), 200);
  assert.equal(frameCount(3600, 3600), 8);
  assert.equal(frameCount(3600), 32);
  // Half a second apart at the closest.
  assert.equal(frameCount(30, 0.1), 60);
  assert.equal(frameCount(2, 10), 4);
  assert.equal(frameCount(0.2, 1), 1);
});

test('frames that are too large together are thinned out evenly', () => {
  const frames = Array.from({ length: 200 }, (_, i) => ({
    mime: 'image/jpeg',
    data: Buffer.alloc(200 * 1024),
    label: String(i),
  }));
  assert.equal(thin(frames.slice(0, 100)).length, 100);
  const kept = thin(frames);
  assert.equal(kept.length, 102);
  assert.ok(kept.reduce((sum, { data }) => sum + data.length, 0) <= limits.maxFramesBytes);
  const gaps = kept.slice(1).map((frame, i) => Number(frame.label) - Number(kept[i]!.label));
  assert.ok(gaps.every((gap) => gap === 1 || gap === 2));
  assert.equal(kept.at(-1)?.label, '199');
});
