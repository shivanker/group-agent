import { makeWASocket, downloadContentFromMessage } from 'baileys';
import { run, type Options } from './runtime.ts';

export async function startWhatsApp(options: Options) {
  return run(options, makeWASocket, downloadContentFromMessage);
}
