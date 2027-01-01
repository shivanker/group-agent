import { setTimeout as delay } from 'node:timers/promises';
import {
  DEFAULT_CONNECTION_CONFIG,
  defaultReconnectPolicy,
  type UserFacingSocketConfig,
  type WASocket,
  type WAMessage,
  type downloadContentFromMessage,
} from 'baileys';
import qr from 'qrcode-terminal';
import { AdapterUnavailable, AmbiguousSend, TooLarge } from '../../../src/shared/adapter.ts';
import { type ChatEvent } from '../../../src/shared/event.ts';
import { forward } from '../../../src/transport/queue.ts';
import { reactions } from '../../../src/transport/reactions.ts';
import { GateAgent, mediaHost, socketHost } from './gate.ts';
import { onOriginals, decryptEdit, preserveRecoveryFlags } from './mutations.ts';
import { normalize, envelope, deletion, user, type MediaRef } from './normalize.ts';
import { openState, authentication, messages, replyWindowMs } from './state.ts';

export type Options = {
  groupId: string;
  dataDir: string;
  gateSocket: string;
  gateToken: string;
  deliver: (event: ChatEvent) => Promise<void>;
  pairing: boolean;
  /** Also post messages that answer no tag, such as one a member planned. Off by default. */
  schedules?: boolean;
  maxMediaBytes: number;
};
type Socket = Pick<
  WASocket,
  'messageSecretStore' | 'ev' | 'connect' | 'destroy' | 'sendMessage' | 'status'
> &
  Partial<Pick<WASocket, 'placeholderResendCache'>>;
type Download = typeof downloadContentFromMessage;

async function readMedia(ref: MediaRef, agent: GateAgent, download: Download, maxBytes: number) {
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
    if (size > maxBytes) throw new TooLarge('WhatsApp media too large');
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
  const edits = new Set<Promise<void>>();
  let caughtUp = false;
  let stopping = false;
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
    const outbox = forward(queue, async (event) => {
      checkFreshness(event);
      await deliver(event);
      eyes.delivered(event);
    });
    const logger = DEFAULT_CONNECTION_CONFIG.logger.child({});
    logger.level = 'silent';
    socket = createSocket({
      auth,
      logger,
      autoConnect: false,
      reconnect: (context) => {
        const retry = defaultReconnectPolicy(context);
        if (retry === false && !stopping && context.initiatedBy !== 'local')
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
    socket.ev.on('connection.update', ({ qr: code, connection, receivedPendingNotifications }) => {
      if (connection === 'connecting' || connection === 'close') caughtUp = false;
      if (receivedPendingNotifications != null) caughtUp = receivedPendingNotifications;
      if (receivedPendingNotifications) eyes.sweep();
      if (stopping || !pairing || !process.stdout.isTTY) return;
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
      const incoming = normalize(groupId, auth.creds.me, frame, origin, queue.sent);
      if (!incoming) return;
      checkFreshness(incoming.event);
      if (queue.accept(incoming)) outbox.wake();
    }
    const alternate = async (jid: string) => (closed ? null : queue.alternate(jid));
    onOriginals(socket.ev, groupId, (frame, origin) => {
      if (closed || !auth.creds.me) return;
      if (!envelope(frame)?.secretEncryptedMessage) return receive(frame, origin);
      const edit = decryptEdit(groupId, auth.creds.me, frame, {
        getParent: (key) => socket.messageSecretStore.get(key),
        lidMapping: { getLIDForPN: alternate, getPNForLID: alternate },
      })
        .then((message) => {
          if (message) receive({ ...frame, message }, origin);
        })
        .catch(() => {
          if (!closed) console.error('Could not process encrypted WhatsApp edit.');
        });
      edits.add(edit);
      void edit.finally(() => edits.delete(edit));
    });
    socket.ev.on('messages.delete', (event) => {
      if (closed) return;
      if ('keys' in event) {
        for (const key of event.keys) receive(deletion(key), 'live');
      } else if (event.jid === groupId && event.all) {
        for (const id of queue.activeIds()) receive(deletion({ id, remoteJid: groupId }), 'live');
      }
    });

    // 'open' precedes offline delivery. A persisted handle may already have
    // been revoked. Wait briefly for ordinary 100 ms Baileys batches, then
    // let the worker retry a longer outage without spending the handle.
    const connected = () => !stopping && caughtUp && socket.status === 'open';
    async function whenReady<T>(use: () => T | Promise<T>): Promise<T> {
      for (let attempt = 0; connected() && attempt < 40; attempt++) {
        if (!socket.ev.isBuffering() && !edits.size) return use();
        await delay(25);
      }
      throw new AdapterUnavailable('WhatsApp is synchronizing');
    }

    // Sends to the group, quoting a member's message when one is given. The caller has
    // already spent what authorizes it.
    async function send(text: string, target?: { id: string; participant: string }) {
      let sent: WAMessage | undefined;
      try {
        sent = await socket.sendMessage(
          groupId,
          { text, linkPreview: null },
          {
            quoted: target && {
              key: { remoteJid: groupId, fromMe: false, ...target },
              message: { conversation: '' },
            },
          },
        );
      } catch {
        // The remote side may already have accepted this send.
        throw new AmbiguousSend('WhatsApp reply outcome unknown');
      }
      const sender = user(auth.creds.me?.id);
      if (!sent?.key.id || !sender) return;
      // emitOwnEvents is off, so the message never comes back as an upsert.
      const recorded = queue.recordSent({
        id: sent.key.id,
        sender,
        text,
        quotedId: target?.id,
        timestamp: now(),
      });
      if (recorded) outbox.wake();
    }

    // Baileys cannot cancel a send, so there is no timeout: the next change for the same message
    // waits for this one to end, or the two could arrive in the wrong order.
    const eyes = reactions(db, {
      send: (target, emoji) =>
        socket.sendMessage(groupId, {
          react: { text: emoji, key: { remoteJid: groupId, fromMe: false, ...target } },
        }),
      ready: connected,
      now,
    });

    // Managed sockets reconnect on transient failures and after a successful
    // pairing. A terminal disconnect requires operator intervention.
    void socket.connect().catch(() => {
      if (!stopping)
        console.error('WhatsApp connection stopped. Check the gate and linked device.');
    });
    outbox.wake();
    return {
      connected,
      prepareReply(handle: string) {
        return whenReady(() => queue.checkReply(handle, now()));
      },
      async media(handle: string): Promise<Buffer> {
        const bytes = await whenReady(() =>
          readMedia(queue.media(handle), cdn, download, options.maxMediaBytes).catch((error) => {
            if (error instanceof TooLarge) throw error;
            throw new Error('WhatsApp media unavailable');
          }),
        );
        // Edits and revokes can arrive during the download.
        return whenReady(() => {
          queue.media(handle);
          return bytes;
        });
      },
      async reply(handle: string, text: string): Promise<void> {
        if (typeof text !== 'string' || !text.trim() || text.length > 65536)
          throw new Error('Invalid WhatsApp reply');
        return whenReady(() => {
          const target = queue.consume(handle, now());
          return send(text, target).finally(() => eyes.wake(target.id));
        });
      },
      async react(handle: string, on: boolean): Promise<void> {
        eyes.set(handle, on);
      },
      ...(options.schedules && {
        async post(
          text: string,
          trace: string,
          quotedId?: string,
          scheduled?: boolean,
        ): Promise<void> {
          if (typeof text !== 'string' || !text.trim() || text.length > 65536)
            throw new Error('Invalid WhatsApp message');
          return whenReady(() => send(text, queue.claimPost(trace, quotedId, scheduled, now())));
        },
      }),
      async close(): Promise<void> {
        if (stopping) return;
        stopping = true;
        outbox.stop();
        eyes.stop();
        try {
          // Keep the handlers and SQLite alive while persisting any final
          // revocations or edits. Deliver the updated outbox on restart.
          socket.ev.flush();
          await Promise.all(edits);
          // Baileys batches secret writes until setImmediate. Closing its
          // store stops retries but does not wait for those writes.
          await socket.messageSecretStore.flush();
        } finally {
          destroyAgents();
          try {
            await socket.destroy();
          } finally {
            await Promise.all(edits);
            closed = true;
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
