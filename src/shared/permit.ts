import { z } from 'zod';

/**
 * TOOL_PERMIT_URL is the one address of a tool-permit server that the gate may call, such as
 * https://permit.example.com/mcp/home. Blank switches API requests off.
 */
export function parsePermitUrl(raw = ''): string | undefined {
  if (!raw) return;
  if (!/^https:\/\/[a-z0-9][a-z0-9.-]*\.[a-z]{2,}\/mcp\/[a-z][a-z0-9-]{0,31}$/.test(raw))
    throw new Error('Invalid TOOL_PERMIT_URL');
  return raw;
}

/** The agent key that tool-permit shows once, when its owner adds an agent. */
export const permitKey = /^tpk_[A-Za-z0-9_-]{43}$/;

// One HTTP request for tool-permit to send with the credentials it holds. The sizes are only
// bounded here. tool-permit checks and normalizes every field, and its refusal says why.
export const apiRequest = z.strictObject({
  connection: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/),
  method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']),
  path: z.string().min(1).max(8192),
  host: z.string().max(253).optional(),
  headers: z.record(z.string().max(64), z.string().max(256)).optional(),
  body: z.string().max(65_536).optional(),
  json: z.unknown().optional(),
});
export type ApiRequest = z.infer<typeof apiRequest>;

/** Asks for the outcome of an earlier request. The rest only labels the audit record. */
export const apiCheck = apiRequest
  .pick({ connection: true, method: true, path: true })
  .extend({ id: z.string().min(1).max(64) });
export type ApiCheck = z.infer<typeof apiCheck>;

export const apiConnection = z.object({ name: z.string(), description: z.string() });
export type ApiConnection = z.infer<typeof apiConnection>;

/**
 * What tool-permit said about a request. "status" is the state of its stored call, or "refused"
 * when it stored none. "id" names the stored call.
 */
export const apiAnswer = z.object({
  id: z.string().optional(),
  status: z.string(),
  text: z.string(),
});
export type ApiAnswer = z.infer<typeof apiAnswer>;

/**
 * The states of a call that is not finished. Its answer is a receipt, never a result. "uncertain"
 * is tool-permit not knowing whether it stored the call: asking for the outcome settles that.
 */
export const openStates = ['pending', 'approved', 'running', 'needs_confirmation', 'uncertain'];
