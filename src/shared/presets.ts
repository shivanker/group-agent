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
export type Model = { provider: z.infer<typeof provider>; id: string; effort?: 'medium' | 'high' };
export type Presets = Record<Role, Model> & {
  transcription: string | null;
  embedding: string | null;
};

export function resolvePresets(env: NodeJS.ProcessEnv): Presets {
  function resolve(role: Role): Model {
    const key = role.toUpperCase();
    const vendor = provider.parse(env[key + '_PROVIDER'] ?? 'openai');
    const selected = modelId.parse(env[key + '_MODEL'] ?? 'latest');
    const id = selected === 'latest' ? latest[vendor][role] : selected;
    // Pin effort to reviewed models so an unrelated override keeps its own API defaults.
    if (vendor === 'anthropic' && id === 'claude-opus-5-5')
      return { provider: vendor, id, effort: 'medium' };
    if (vendor === 'anthropic' && id === 'claude-haiku-5-5')
      return { provider: vendor, id, effort: 'high' };
    return { provider: vendor, id };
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

// US dollars for a million tokens, as the providers listed them on 1 January 2027. See
// docs/models.md. "read" and "write" are input tokens that the provider took from its prompt
// cache or stored there. "long" multiplies every price for a prompt above that many tokens.
type Price = Record<'input' | 'read' | 'write' | 'output', number> & {
  long?: { above: number; input: number; output: number };
};
const long = { above: 272_000, input: 2, output: 1.5 };
// Also stands for a model that is not listed, so that it is not counted too low.
const highest: Price = { input: 10, read: 1, write: 12.5, output: 50, long };
export const prices: Record<string, Price> = {
  'gpt-6.3-astra': { input: 8, read: 0.4, write: 10, output: 40, long },
  'gpt-6.2-astra': { input: 8, read: 0.4, write: 10, output: 40, long },
  'gpt-6-astra': highest,
  'gpt-6.2-sol': { input: 2, read: 0.1, write: 2.5, output: 10, long },
  'gpt-6.1-sol': { input: 2, read: 0.1, write: 2.5, output: 10, long },
  'gpt-6-sol': { input: 2, read: 0.2, write: 2.5, output: 10, long },
  'gpt-6.1-terra': { input: 1, read: 0.05, write: 1.25, output: 5, long },
  'gpt-6-luna': { input: 0.1, read: 0.01, write: 0.125, output: 0.5, long },
  'claude-fable-5-2': { input: 8, read: 0.2, write: 10, output: 40 },
  'claude-fable-5-1': { input: 10, read: 0.25, write: 12.5, output: 50 },
  'claude-fable-5': { input: 10, read: 1, write: 12.5, output: 50 },
  'claude-opus-5-6': { input: 4, read: 0.2, write: 5, output: 20 },
  'claude-opus-5-5': { input: 4, read: 0.2, write: 5, output: 20 },
  'claude-opus-5': { input: 5, read: 0.5, write: 6.25, output: 25 },
  'claude-sonnet-5-6': { input: 2, read: 0.1, write: 2.5, output: 10 },
  'claude-sonnet-5-5': { input: 2, read: 0.1, write: 2.5, output: 10 },
  'claude-sonnet-5': { input: 2, read: 0.2, write: 2.5, output: 10 },
  'claude-haiku-5-5': {
    input: 0.1,
    read: 0.01,
    write: 0.125,
    output: 0.5,
    long: { above: 100_000, input: 5, output: 5 },
  },
};

/** The tokens of one completion. Each input token is in exactly one of the first three. */
export type Tokens = Record<'input' | 'read' | 'write' | 'output', number>;
export function costOf(id: string, { input, read, write, output }: Tokens): number {
  const price = prices[id] ?? highest;
  const more = price.long && input + read + write > price.long.above ? price.long : undefined;
  const paid = input * price.input + read * price.read + write * price.write;
  return (paid * (more?.input ?? 1) + output * price.output * (more?.output ?? 1)) / 1_000_000;
}

/** DAILY_BUDGET_USD is what the smart model may cost within 24 hours. 0 means no cap. */
export function parseBudget(raw = '20'): number {
  if (!/^\d+(?:\.\d+)?$/.test(raw) || Number(raw) > 1000)
    throw new Error('Invalid DAILY_BUDGET_USD');
  return Number(raw);
}

export function nativeVideoLimit(presets: Presets) {
  return presets.quick.provider === 'openai' && presets.quick.id === 'gpt-6.3-astra'
    ? 24 * 1024 * 1024
    : 0;
}
