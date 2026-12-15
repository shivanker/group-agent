import {
  DEFAULT_CONNECTION_CONFIG,
  WAMessageStubType,
  type UserFacingSocketConfig,
  type WASocket,
  type WAMessage,
  type downloadContentFromMessage,
} from 'baileys';
import qr from 'qrcode-terminal';
import { type ChatEvent } from '../../../src/shared/event.ts';
import { GateAgent, mediaHost, socketHost } from './gate.ts';
import { normalize, deletion, type MediaRef } from './normalize.ts';
import { openState, authentication, messages } from './state.ts';

export type Options = {
  groupId: string;
  dataDir: string;
  gateSocket: string;
  gateToken: string;
  deliver: (event: ChatEvent) => Promise<void>;
  pairing: boolean;
};
type Socket = Pick<WASocket, 'ev' | 'connect' | 'destroy' | 'sendMessage' | 'status'>;
type Download = typeof downloadContentFromMessage;

// Only normalized events are retried. A core ack can get lost, so the event
// including its original handles stays in SQLite until deliver resolves.
function forward(queue: ReturnType<typeof messages>, deliver: Options['deliver']) {
  let stopped = false;
  let running = false;
  let timer: NodeJS.Timeout | undefined;
  let delay = 1000;

  async function drain() {
    running = true;
    try {
      while (!stopped) {
        const event = queue.next();
        if (!event) break;
        const id = event.eventId;
        await deliver(event);
        if (stopped) break;
        queue.ack(id);
        delay = 1000;
      }
    } catch {
      if (!stopped) {
        timer = setTimeout(() => {
          timer = undefined;
          wake();
        }, delay);
        delay = Math.min(delay * 2, 60000);
      }
    } finally {
      running = false;
    }
  }
  function wake() {
    if (!running && !timer && !stopped) void drain();
  }
  return {
    wake,
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

async function readMedia(ref: MediaRef, agent: GateAgent, download: Download) {
  const stream = await download(
    { directPath: ref.directPath, mediaKey: Buffer.from(ref.key, 'base64') },
    ref.kind === 'pdf' ? 'document' : ref.kind,
    { host: mediaHost, agent, options: { signal: AbortSignal.timeout(90000) } },
  );
  const chunks: Buffer[] = [];
  let size = 0;
  // Baileys verifies the MAC at end-of-stream. Never release partial plaintext.
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > 32 * 1024 * 1024) throw new Error('WhatsApp media too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export function run(
  options: Options,
  createSocket: (config: UserFacingSocketConfig) => Socket,
  download: Download,
) {
  const { groupId, dataDir, gateSocket, gateToken, pairing, deliver } = options;
  if (pairing && !process.stdout.isTTY)
    throw new Error('WhatsApp pairing needs a private terminal');
  const ws = new GateAgent(gateSocket, gateToken, socketHost);
  // Even when history sync is off, Baileys may request account-wide app-state
  // blobs. Deny these. Only a validated group media handle gets the CDN agent.
  const blocked = new GateAgent(gateSocket, gateToken, null);
  const cdn = new GateAgent(gateSocket, gateToken, mediaHost);
  const db = openState(dataDir, groupId);
  let closed = false;
  let socket: Socket;
  const destroyAgents = () => {
    ws.destroy();
    blocked.destroy();
    cdn.destroy();
  };
  try {
    const { auth, save } = authentication(db, groupId);
    if (!auth.creds.me && !pairing) throw new Error('WhatsApp requires explicit pairing');
    const queue = messages(db, groupId);
    const outbox = forward(queue, deliver);
    const logger = DEFAULT_CONNECTION_CONFIG.logger.child({});
    logger.level = 'silent';
    socket = createSocket({
      auth,
      logger,
      autoConnect: false,
      agent: ws,
      fetchAgent: blocked,
      shouldIgnoreJid: (jid) => jid !== groupId,
      shouldSyncHistoryMessage: () => false,
      syncFullHistory: false,
      autoImportGroupHistory: false,
      fireInitQueries: false,
      markOnlineOnConnect: false,
      emitOwnEvents: false,
      enableRecentMessageCache: false,
      generateHighQualityLinkPreview: false,
      getMessage: async () => undefined,
    });
    socket.ev.on('creds.update', () => {
      if (!closed) save();
    });
    let announced = false;
    socket.ev.on('connection.update', ({ qr: code, connection }) => {
      if (closed || !pairing || !process.stdout.isTTY) return;
      // isNewLogin precedes the pairing acknowledgement and mandatory restart.
      // Wait for the authenticated connection before inviting the operator to stop.
      if (connection === 'open' && auth.creds.me && !announced) {
        save();
        announced = true;
        console.info('WhatsApp paired. Credentials saved. You can stop the pairing container now.');
      }
      if (code && !auth.creds.me) {
        qr.generate(code, { small: true }, (output) => process.stdout.write(output + '\n'));
      }
    });

    function receive(frame: WAMessage, origin: 'history' | 'live') {
      if (closed || frame.key?.remoteJid !== groupId) return;
      const incoming = normalize(groupId, auth.creds.me, frame, origin);
      if (incoming && queue.accept(incoming)) outbox.wake();
    }
    socket.ev.on('messages.upsert', ({ type, messages, requestId }) => {
      const origin = type === 'notify' && !requestId ? 'live' : 'history';
      for (const frame of messages) receive(frame, origin);
    });
    socket.ev.on('messages.update', (updates) => {
      for (const { key, update } of updates) {
        if (key.remoteJid !== groupId) continue;
        if (update.messageStubType === WAMessageStubType.REVOKE || update.message?.editedMessage) {
          // update.key on a revoke identifies the action, not the target.
          receive(
            {
              key,
              message: update.message,
              messageTimestamp: update.messageTimestamp,
              messageStubType: update.messageStubType,
            },
            'live',
          );
        }
      }
    });
    socket.ev.on('messages.delete', (event) => {
      if (closed) return;
      if ('keys' in event) {
        for (const key of event.keys) receive(deletion(key), 'live');
      } else if (event.jid === groupId && event.all) {
        for (const id of queue.activeIds()) receive(deletion({ id, remoteJid: groupId }), 'live');
      }
    });

    // Managed sockets reconnect on transient failures and after a successful
    // pairing. A terminal disconnect requires operator intervention.
    void socket.connect().catch(() => {
      if (!closed) console.error('WhatsApp connection stopped. Check the gate and linked device.');
    });
    outbox.wake();
    return {
      async media(handle: string): Promise<Buffer> {
        if (closed) throw new Error('WhatsApp closed');
        const ref = queue.media(handle);
        try {
          const bytes = await readMedia(ref, cdn, download);
          if (closed) throw new Error();
          queue.media(handle); // edits and revokes can race a download
          return bytes;
        } catch {
          throw new Error('WhatsApp media unavailable');
        }
      },
      async reply(handle: string, text: string): Promise<void> {
        if (closed || socket.status !== 'open') throw new Error('WhatsApp disconnected');
        if (typeof text !== 'string' || !text.trim() || text.length > 65536)
          throw new Error('Invalid WhatsApp reply');
        const target = queue.consume(handle);
        try {
          await socket.sendMessage(
            groupId,
            { text, linkPreview: null },
            {
              quoted: {
                key: { remoteJid: groupId, fromMe: false, ...target },
                message: { conversation: '' },
              },
            },
          );
        } catch {
          // The remote side may already have accepted this send.
          throw new Error('WhatsApp reply outcome unknown');
        }
      },
      async close(): Promise<void> {
        if (closed) return;
        closed = true;
        outbox.stop();
        destroyAgents();
        try {
          await socket.destroy();
        } finally {
          db.close();
        }
      },
    };
  } catch (error) {
    destroyAgents();
    db.close();
    throw error;
  }
}
