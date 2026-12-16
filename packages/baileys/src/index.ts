import { makeWASocket, downloadContentFromMessage } from 'baileys';
import { run, type Options } from './runtime.ts';

export async function startBaileys(options: Options) {
  return run(options, makeWASocket, downloadContentFromMessage);
}
