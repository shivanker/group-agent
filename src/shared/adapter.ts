// The transport owns the addressing and the lifetime of both capabilities.
// A preflight saves model work after a restart. It never reserves a send.
export type Adapter = {
  media(handle: string): Promise<Buffer>;
  prepareReply?(handle: string): Promise<void>;
  reply(handle: string, text: string, trace: string): Promise<void>;
  /**
   * Posts a message that answers no tag: a task a member planned, or the outcome of an API
   * request. The transport accepts each trace once, limits how many an hour, and quotes the
   * given message if it still has it. Absent unless the operator enabled one of the two.
   */
  post?(text: string, trace: string, quotedId?: string): Promise<void>;
};

export class InvalidCapability extends Error {}
export class Throttled extends Error {}
export class AmbiguousSend extends Error {}
export class AdapterUnavailable extends Error {}
