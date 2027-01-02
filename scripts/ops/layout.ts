// Directories below data/<mode>. IPC is always recreated, never backed up.
export const persistent = ['core', 'gate', 'adapter', 'audit'];
export const sockets = ['core', 'adapter', 'gate-core', 'gate-adapter'];
export const ipc = ['ipc', ...sockets.map((name) => 'ipc/' + name)];
export const serviceSecrets = [...sockets, 'import', 'members', 'operator'];
export const providers = ['openai', 'anthropic'];
// Created empty by setup. Needed only while the matching setting is in use.
export const optionalKeys = ['github', 'tool-permit'];

// An instance is one separate agent with its own .env.<name>, data/<name>, secrets/<name>,
// Compose project group-agent-<name>, ports and keys. `live` is the default and `demo` the
// offline demo. Every other name is a live instance. `example` would collide with .env.example.
export type Mode = 'live' | 'demo';
export const modeOf = (instance: string): Mode => (instance === 'demo' ? 'demo' : 'live');
export const validInstance = (name: string) =>
  /^[a-z][a-z0-9-]{0,23}$/.test(name) && name !== 'example';
// Mirrors gowaEnvFile in src/runtime/gowa.ts. Also keeps the path valid in a systemd unit.
export const safeAbsolute = (path: string) =>
  /^\/[A-Za-z0-9._/-]{1,255}$/.test(path) && !path.split('/').some((part) => /^\.\.?$/.test(part));
