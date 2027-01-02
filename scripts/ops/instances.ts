// The instances set up in this checkout and the loopback ports each one listens on.
// Only Node built-ins, so setup can run it before npm ci.
import { readdirSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { validInstance } from './layout.ts';

export function instanceNames() {
  return readdirSync('.')
    .filter((file) => file.startsWith('.env.'))
    .map((file) => file.slice(5))
    .filter(validInstance)
    .sort();
}

// The viewer always listens. The GOWA webhook listens only for the GOWA transport,
// unless `webhook` asks for it anyway, as for an instance that is being created.
export function ports(env: NodeJS.Dict<string>, webhook = env.WHATSAPP_TRANSPORT === 'gowa') {
  const used: [string, string][] = [['VIEWER_PORT', env.VIEWER_PORT ?? '']];
  if (webhook) used.push(['GOWA_WEBHOOK_PORT', env.GOWA_WEBHOOK_PORT ?? '']);
  return used.filter(([, port]) => port);
}

/** Lists each port of this instance that another instance in the checkout also uses. */
export function portClashes(instance: string, env: NodeJS.Dict<string>, webhook?: boolean) {
  const own = ports(env, webhook);
  const issues: string[] = [];
  if (new Set(own.map(([, port]) => port)).size < own.length)
    issues.push(`Use different ports for VIEWER_PORT and GOWA_WEBHOOK_PORT in .env.${instance}.`);
  for (const other of instanceNames()) {
    if (other === instance) continue;
    let theirs: [string, string][];
    try {
      theirs = ports(parseEnv(readFileSync('.env.' + other, 'utf8')));
    } catch {
      continue; // The other instance reports its own unreadable settings.
    }
    for (const [key, port] of own)
      if (theirs.some(([, used]) => used === port))
        issues.push(
          `${key} ${port} in .env.${instance} is also used by the instance ${other}. Choose a free port.`,
        );
  }
  return issues;
}
