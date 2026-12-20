// Directories below data/<mode>. IPC is always recreated, never backed up.
export const persistent = ['core', 'gate', 'adapter', 'audit'];
export const sockets = ['core', 'adapter', 'gate-core', 'gate-adapter'];
export const ipc = ['ipc', ...sockets.map((name) => 'ipc/' + name)];
export const serviceSecrets = [...sockets, 'import', 'members', 'operator'];
export const providers = ['openai', 'anthropic'];
// Created empty by setup. Needed only while the matching setting is in use.
export const optionalKeys = ['github', 'tool-permit'];
