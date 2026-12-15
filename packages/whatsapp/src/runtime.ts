import {
  DEFAULT_CONNECTION_CONFIG,
  defaultReconnectPolicy,
  type UserFacingSocketConfig,
  type WASocket,
  type WAMessage,
  type downloadContentFromMessage,
} from 'baileys';
import qr from 'qrcode-terminal';
import { AmbiguousSend } from '../../../src/shared/adapter.ts';
import { type ChatEvent } from '../../../src/shared/event.ts';
import { GateAgent, mediaHost, socketHost } from './gate.ts';
import { onOriginals, decryptEdit, preserveRecoveryFlags } from './mutations.ts';
import { normalize, envelope, deletion, type MediaRef } from './normalize.ts';
import { openState, authentication, messages, replyWindowMs } from './state.ts';

export type Options = {
  groupId: string;
  dataDir: string;
  gateSocket: string;
  gateToken: string;
  deliver: (event: ChatEvent) => Promise<void>;
  pairing: boolean;
};
type Socket = Pick<
  WASocket,
  'messageSecretStore' | 'ev' | 'connect' | 'destroy' | 'sendMessage' | 'status'
> &
  Partial<Pick<WASocket, 'placeholderResendCache'>>;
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
  now: () => number = Date.now,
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
    // Recheck on every attempt. Even the first delivery may have spent
    // the entire live window behind another event or waiting for a restart.
    const outbox = forward(queue, (event) => {
      checkFreshness(event);
      return deliver(event);
    });
    const logger = DEFAULT_CONNECTION_CONFIG.logger.child({});
    logger.level = 'silent';
    socket = createSocket({
      auth,
      logger,
      autoConnect: false,
      reconnect: (context) => {
        const retry = defaultReconnectPolicy(context);
        if (retry === false && !closed && context.initiatedBy !== 'local')
          console.error('WhatsApp disconnected. Check the linked device before restarting.');
        return retry;
      },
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
    if (socket.placeholderResendCache)
      preserveRecoveryFlags(socket.placeholderResendCache, groupId);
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

    function checkFreshness(event: ChatEvent) {
      if (event.kind === 'delete' || event.origin !== 'live') return;
      const age = now() - event.timestamp;
      if (pairing || age > replyWindowMs || age < -60_000) {
        event.origin = 'history';
        delete event.replyHandle;
      }
    }
    function receive(frame: WAMessage, origin: 'history' | 'live') {
      if (closed || frame.key?.remoteJid !== groupId) return;
      const incoming = normalize(groupId, auth.creds.me, frame, origin);
      if (!incoming) return;
      checkFreshness(incoming.event);
      if (queue.accept(incoming)) outbox.wake();
    }
    const alternate = async (jid: string) => (closed ? null : queue.alternate(jid));
    onOriginals(socket.ev, groupId, (frame, origin) => {
      if (closed || !auth.creds.me) return;
      if (!envelope(frame)?.secretEncryptedMessage) return receive(frame, origin);
      void decryptEdit(groupId, auth.creds.me, frame, {
        getParent: (key) => socket.messageSecretStore.get(key),
        lidMapping: { getLIDForPN: alternate, getPNForLID: alternate },
      })
        .then((message) => {
          if (message) receive({ ...frame, message }, origin);
        })
        .catch(() => {
          if (!closed) console.error('Could not process encrypted WhatsApp edit.');
        });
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
      connected: () => !closed && socket.status === 'open',
      async prepareReply(handle: string) {
        queue.checkReply(handle, now());
      },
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
        const target = queue.consume(handle, now());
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
          throw new AmbiguousSend('WhatsApp reply outcome unknown');
        }
      },
      async close(): Promise<void> {
        if (closed) return;
        closed = true;
        outbox.stop();
        try {
          // Baileys batches secret writes until setImmediate. Closing its
          // store stops retries but does not wait for those writes.
          await socket.messageSecretStore.flush();
        } finally {
          destroyAgents();
          try {
            await socket.destroy();
          } finally {
            db.close();
          }
        }
      },
    };
  } catch (error) {
    destroyAgents();
    db.close();
    throw error;
  }
}
