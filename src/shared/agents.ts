import { z } from 'zod';

// Requests that pass through the router that stands between the agents of one account.
// Each is off unless the operator enabled it for the instance.

/** A question to another agent, or a task handed to it. The router checks that a grant allows it. */
export const agentRequest = z.strictObject({
  agent: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/),
  kind: z.enum(['ask', 'handoff']),
  text: z.string().min(1).max(16_000),
  /** Asks the other agent to start over instead of continuing its earlier work. */
  fresh: z.boolean().optional(),
});
export type AgentRequest = z.infer<typeof agentRequest>;

/** An agent that this one may reach, and how. */
export const agentPeer = z.strictObject({
  name: agentRequest.shape.agent,
  allow: z.array(agentRequest.shape.kind).min(1).max(2),
  about: z.string().max(300),
});
export type AgentPeer = z.infer<typeof agentPeer>;

/** What came of asking for a voice call. The router, never the agent, decides who is rung. */
export const callAnswer = z.strictObject({
  status: z.enum(['ringing', 'refused']),
  why: z
    .enum([
      'calls_off',
      'quiet_hours',
      'daily_limit',
      'busy',
      'sender_unknown',
      'not_callable',
      'voice_down',
    ])
    .optional(),
});
export type CallAnswer = z.infer<typeof callAnswer>;
