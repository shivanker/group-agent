/** The longest text a transport takes: a reply of 8,000 characters with its sources. */
export const maxOutgoing = 10_000;

// The transport owns the addressing and the lifetime of both capabilities.
// A preflight saves model work after a restart. It never reserves a send.
export type Adapter = {
  media(handle: string): Promise<Buffer>;
  prepareReply?(handle: string): Promise<void>;
  reply(handle: string, text: string, trace: string): Promise<void>;
  /**
   * Posts a message that answers no tag: a task a member planned, or the outcome of an API
   * request. The transport accepts each trace once, limits how many scheduled ones an hour, and
   * quotes the given message if it still has it. Absent unless the operator enabled one of the two.
   */
  post?(text: string, trace: string, quotedId?: string, scheduled?: boolean): Promise<void>;
  /**
   * Shows 👀 on the message behind a reply handle, or takes it off. The transport does so by itself
   * for a tag and when the reply is sent. It never throws, because nothing waits for a reaction.
   */
  react?(handle: string, on: boolean): Promise<void>;
};

export class InvalidCapability extends Error {}
export class Throttled extends Error {}
/** Media above the operator's limit. Another try cannot help. */
export class TooLarge extends Error {}
export class AmbiguousSend extends Error {}
export class AdapterUnavailable extends Error {}
