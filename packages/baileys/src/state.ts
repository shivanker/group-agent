import type { DatabaseSync } from 'node:sqlite';
import {
  BufferJSON,
  initAuthCreds,
  type AuthenticationState,
  type SignalDataType,
  type SignalDataTypeMap,
  type SignalKeyStore,
} from 'baileys';
import {
  messages as sharedMessages,
  openState as openDatabase,
  transaction,
} from '../../../src/transport/queue.ts';
import type { MediaRef } from './normalize.ts';

export { replyWindowMs } from '../../../src/transport/queue.ts';
export const messages = sharedMessages<MediaRef>;

export function openState(dataDir: string, groupId: string) {
  return openDatabase(dataDir, groupId, 'whatsapp');
}

// Baileys can receive account-wide sync/control frames even with shouldIgnoreJid.
// Keep Signal material and the selected group's sender keys and message secrets.
// In particular, never persist contacts, app-state snapshots, device lists,
// privacy tokens, or bulk PN <-> LID directories.
function keep(group: string, type: string, name: string) {
  switch (type) {
    case 'pre-key':
    case 'session':
    case 'identity-key':
      return true;
    case 'sender-key':
      return name.startsWith(group + '::');
    case 'sender-key-memory':
      return name === group;
    case 'message-secret':
      return name.startsWith(group + '_');
    default:
      return false;
  }
}

export function authentication(db: DatabaseSync, groupId: string) {
  const row = db.prepare('SELECT creds FROM account WHERE group_id=?').get(groupId);
  if (!row) throw new Error('Invalid WhatsApp account scope');
  const creds: AuthenticationState['creds'] =
    row.creds === null ? initAuthCreds() : JSON.parse(String(row.creds), BufferJSON.reviver);
  const read = db.prepare('SELECT data FROM keys WHERE type=? AND name=?');
  const put = db.prepare('INSERT OR REPLACE INTO keys(type,name,data) VALUES(?,?,?)');
  const remove = db.prepare('DELETE FROM keys WHERE type=? AND name=?');
  const keys: SignalKeyStore = {
    get<T extends SignalDataType>(type: T, names: string[]) {
      const result: Record<string, SignalDataTypeMap[T]> = Object.create(null);
      for (const name of names) {
        const item = read.get(type, name);
        if (item) result[name] = JSON.parse(String(item.data), BufferJSON.reviver);
      }
      return result;
    },
    set(data) {
      transaction(db, () => {
        for (const [type, entries] of Object.entries(data)) {
          for (const [name, value] of Object.entries(entries)) {
            if (!keep(groupId, type, name)) continue;
            if (value === null) remove.run(type, name);
            else put.run(type, name, JSON.stringify(value, BufferJSON.replacer));
          }
        }
      });
    },
    async *listIds(type) {
      for (const row of db.prepare('SELECT name FROM keys WHERE type=?').iterate(type))
        yield String(row.name);
    },
  };
  function save() {
    const me = creds.me;
    const data = {
      ...creds,
      processedHistoryMessages: [],
      additionalData: undefined,
      pairingCode: undefined,
      me: me && { id: me.id, lid: me.lid, phoneNumber: me.phoneNumber },
    };
    db.prepare('UPDATE account SET creds=?').run(JSON.stringify(data, BufferJSON.replacer));
  }
  return { auth: { creds, keys }, save };
}
