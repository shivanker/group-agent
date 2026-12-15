import { z } from 'zod';
import type { Role } from './models.ts';

// "latest" resolves locally. A provider release cannot silently change the model
// or its media handling. Review docs/models.md and the request fixtures together.
export const latest = {
  openai: { smart: 'gpt-6.3-astra', quick: 'gpt-6-luna' },
  anthropic: { smart: 'claude-opus-5-5', quick: 'claude-haiku-5-5' },
} as const;

const provider = z.enum(['openai', 'anthropic']);
const modelId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/);
export type Model = { provider: z.infer<typeof provider>; id: string };
export type Presets = Record<Role, Model> & {
  transcription: string | null;
  embedding: string | null;
};

export function resolvePresets(env: NodeJS.ProcessEnv): Presets {
  function resolve(role: Role): Model {
    const key = role.toUpperCase();
    const vendor = provider.parse(env[key + '_PROVIDER'] ?? 'openai');
    const selected = modelId.parse(env[key + '_MODEL'] ?? 'latest');
    return { provider: vendor, id: selected === 'latest' ? latest[vendor][role] : selected };
  }
  function optional(name: string, defaultId: string) {
    const value = modelId.parse(env[name] ?? defaultId);
    return value === 'off' ? null : value;
  }
  return {
    smart: resolve('smart'),
    quick: resolve('quick'),
    transcription: optional('TRANSCRIPTION_MODEL', 'gpt-transcribe'),
    embedding: optional('EMBEDDING_MODEL', 'text-embedding-3-small'),
  };
}

export function nativeVideoLimit(presets: Presets) {
  return presets.quick.provider === 'openai' && presets.quick.id === 'gpt-6.3-astra'
    ? 24 * 1024 * 1024
    : 0;
}
