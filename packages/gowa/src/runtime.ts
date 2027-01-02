import { createHmac, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { adapterServer, delivery } from '../../../src/runtime/adapter.ts';
import {
  AdapterUnavailable,
  AmbiguousSend,
  InvalidCapability,
} from '../../../src/shared/adapter.ts';
import { isDirectChat, type ChatEvent } from '../../../src/shared/event.ts';
import { listenLocal, readBytes, RpcError, type Endpoint } from '../../../src/shared/rpc.ts';
import { forward, messages, openState, replyWindowMs, user } from '../../../src/transport/queue.ts';
import { reactions } from '../../../src/transport/reactions.ts';
import { answerAgents } from './a2a.ts';
import { gowaClient, readMedia } from './client.ts';
import { normalize, type MediaRef } from './normalize.ts';
import { agents, routerClient } from './router.ts';
import { isVoice, voiceCalls } from './voice.ts';

type Options = Parameters<typeof gowaClient>[0] & {
  lid?: string;
  webhookPort: number;
  secret: string;
  mode: 'intake' | 'live';
  /** Also post messages that answer no tag, such as one a member planned. Off by default. */
  schedules?: boolean;
  // Each of these needs the router in place of GOWA. Off by default.
  /** Voice calls: asking the router to ring the sender, and the calls it passes on. */
  calls?: boolean;
  /** Questions and tasks for other agents. */
  agentRequests?: boolean;
  /** Questions from other agents. */
  answerAgents?: boolean;
  maxMediaBytes: number;
  dataDir: string;
  mediaDir: string;
  core: Endpoint;
  gate: Endpoint;
  adapter: Endpoint;
};

export async function startGowa(options: Options) {
  const { groupId, secret, gate, core, adapter, mode } = options;
  if (!secret || !['intake', 'live'].includes(mode)) throw new Error('Missing GOWA settings');
  const client = gowaClient(options);
  const direct = isDirectChat(groupId);
  const deliver = delivery(groupId, core, gate);
  const router = routerClient(options);
  const peers = options.agentRequests ? agents(router) : undefined;
  const voice = options.calls
    ? voiceCalls({
        groupId,
        self: options.self,
        mode,
        core,
        accept: (incoming) => queue.accept(incoming),
        wake: () => outbox?.wake(),
      })
    : undefined;
  const asked = options.answerAgents ? answerAgents({ core, mode }) : undefined;
  // Take the same exclusive socket lock as Baileys before opening any state.
  let db: ReturnType<typeof openState> | undefined;
  let queue: ReturnType<typeof messages<MediaRef>>;
  let outbox: ReturnType<typeof forward> | undefined;
  let eyes: ReturnType<typeof reactions> | undefined;
  let stopping = false;

  function restrict(event: ChatEvent) {
    const age = Date.now() - event.timestamp;
    if (mode === 'intake' || age > replyWindowMs || age < -60_000) {
      event.origin = 'history';
      delete event.replyHandle;
    }
  }
  async function ready(handle: string) {
    if (mode !== 'live') throw new InvalidCapability();
    if (!outbox || stopping) throw new AdapterUnavailable();
    queue.checkReply(handle, Date.now());
    const id = queue.replyTo(handle) ?? '';
    // A call needs no WhatsApp for its answer, and a group never gets a late one.
    if (isVoice(id) && (voice?.waiting(id) || !direct)) return;
    if (!(await client.ready()) || stopping) throw new AdapterUnavailable();
  }
  async function live<T>(run: () => Promise<T>) {
    if (mode !== 'live') throw new InvalidCapability();
    return run();
  }
  // The caller has already spent what authorizes this send.
  async function send(text: string, quotedId?: string) {
    let id: string;
    try {
      id = await client.send(quotedId, text);
    } catch {
      throw new AmbiguousSend();
    }
    const sender = user(options.self);
    if (!sender) return;
    // GOWA is not expected to report its own send. If it does, this is a duplicate.
    const recorded = queue.recordSent({ id, sender, text, quotedId, timestamp: Date.now() });
    if (recorded) outbox?.wake();
  }
  const rpc = adapterServer(
    {
      connected: () => !!outbox && !stopping,
      status: () => ({
        mode,
        pending: Number(db?.prepare('SELECT count(*) AS n FROM outbox').get()?.n),
      }),
      // Prevent GOWA turning text into mentions. Check the final text at the gate.
      formatReply: (text) => text.replace(/@(?=\d)/g, '＠'),
      prepareReply: ready,
      async reply(handle, text) {
        await ready(handle);
        const { id } = queue.consume(handle);
        if (isVoice(id)) {
          if (voice?.answer(id, text)) return;
          // The call has moved on. What one member asked on it is no news for the group.
          if (!direct) return console.warn('voice answer late, dropped');
          return send(text);
        }
        // One to one, quoting the message right above the answer only repeats it.
        const quoted = direct && queue.latest(id) ? undefined : id;
        await send(text, quoted).finally(() => eyes?.wake(id));
      },
      async react(handle, on) {
        eyes?.set(handle, on);
      },
      ...(options.schedules && {
        async post(text: string, trace: string, quotedId?: string, scheduled?: boolean) {
          if (mode !== 'live') throw new InvalidCapability();
          if (!outbox || stopping || !(await client.ready()) || stopping)
            throw new AdapterUnavailable();
          const quote = queue.claimPost(trace, quotedId, scheduled)?.id;
          // An outcome of something asked on a call is no news for the group, and quotes nothing.
          if (quotedId && isVoice(quotedId)) {
            if (!direct) return console.warn('voice outcome dropped');
            return send(text);
          }
          await send(text, quote);
        },
      }),
      ...(options.calls && {
        async callMe(messageId: string, reason: string) {
          if (mode !== 'live') throw new InvalidCapability();
          if (!outbox || stopping) throw new AdapterUnavailable();
          // Only someone else's message that this chat still has can ask for a call.
          const own = [user(options.self), user(options.lid)].filter((jid) => jid !== undefined);
          if (!queue.has(messageId, own))
            return { status: 'refused' as const, why: 'sender_unknown' as const };
          return router.callMe(messageId, groupId, reason);
        },
      }),
      ...(peers && {
        agentPeers: () => peers.peers(),
        agentRequest: ({ trace: _, ...request }) => live(() => peers.request(request)),
        agentCheck: (agent: string, id: string) => live(() => peers.check(agent, id)),
      }),
      async media(handle) {
        if (mode !== 'live') throw new InvalidCapability();
        if (!outbox || stopping) throw new AdapterUnavailable();
        const bytes = await readMedia(options.mediaDir, queue.media(handle), options.maxMediaBytes);
        queue.media(handle); // An edit or revoke may have arrived during the read.
        return bytes;
      },
    },
    adapter.token,
    gate,
  );

  // The router's calls, signed as its webhooks are. Absent unless the operator enabled them.
  const routes: Record<string, (body: unknown, version?: string | string[]) => unknown> = {
    ...(voice && { '/voice': (body: unknown) => voice.handle(body) }),
    ...(asked && {
      '/a2a': (body: unknown, version?: string | string[]) =>
        asked.handle(body, typeof version === 'string' ? version : undefined),
    }),
  };
  const webhook = createServer(
    { requestTimeout: 15000, headersTimeout: 5000 },
    async (req, res) => {
      try {
        const route = req.url ?? '';
        if (req.method !== 'POST' || (route !== '/gowa/webhook' && !Object.hasOwn(routes, route)))
          throw new RpcError(404);
        const bytes = await readBytes(req, 2 * 1024 * 1024);
        const header = req.headers['x-hub-signature-256'];
        const expected = createHmac('sha256', secret).update(bytes).digest();
        if (
          typeof header !== 'string' ||
          !/^sha256=[a-f0-9]{64}$/.test(header) ||
          !timingSafeEqual(expected, Buffer.from(header.slice(7), 'hex'))
        )
          throw new RpcError(401);
        let body: unknown;
        try {
          body = JSON.parse(bytes.toString());
        } catch {
          throw new RpcError(400);
        }
        if (route !== '/gowa/webhook') {
          const answer = await routes[route]!(body, req.headers['a2a-version']);
          // A held answer should not hold up a restart as an open connection.
          return res
            .writeHead(200, {
              'content-type': 'application/json',
              'cache-control': 'no-store',
              connection: 'close',
            })
            .end(JSON.stringify(answer));
        }
        const incoming = normalize(body, options, queue.sent);
        // Those IDs belong to lines of voice calls.
        if (incoming && !isVoice(incoming.event.messageId)) {
          restrict(incoming.event);
          // Acknowledge only after the revision and pending delivery commit together.
          if (queue.accept(incoming)) outbox?.wake();
        }
        res.writeHead(200).end();
      } catch (error) {
        res
          .writeHead(error instanceof RpcError ? error.status : 500, { connection: 'close' })
          .end();
      }
    },
  );
  webhook.maxConnections = 32;
  async function close() {
    stopping = true;
    voice?.stop();
    peers?.stop();
    outbox?.stop();
    eyes?.stop();
    if (webhook.listening) await new Promise<void>((resolve) => webhook.close(() => resolve()));
    await new Promise<void>((resolve) => rpc.close(() => resolve()));
    db?.close();
  }
  await listenLocal(rpc, adapter.socketPath);
  try {
    db = openState(options.dataDir, groupId, 'gowa');
    db.prepare('UPDATE account SET creds=? WHERE creds IS NULL').run(options.self);
    if (!db.prepare('SELECT 1 FROM account WHERE creds=?').get(options.self))
      throw new Error('GOWA account mismatch');
    queue = messages<MediaRef>(db, groupId);
    webhook.listen(options.webhookPort, '127.0.0.1');
    await once(webhook, 'listening');
    const address = webhook.address();
    if (!address || typeof address === 'string') throw new Error('Webhook unavailable');
    if (mode === 'live') {
      // An intake backlog can contain text that was already edited or
      // revoked. Only the latest revision should reach the gate and core.
      const current = db.prepare('SELECT event FROM current WHERE id=?');
      const shown = reactions(db, {
        send: ({ id }, emoji) => client.react(id, emoji),
        ready: client.ready,
      });
      eyes = shown;
      outbox = forward(queue, async (event) => {
        if (current.get(event.messageId)?.event !== event.eventId) return;
        restrict(event);
        await deliver(event);
        shown.delivered(event);
      });
      outbox.wake();
    }
    return { port: address.port, close };
  } catch (error) {
    await close();
    throw error;
  }
}
