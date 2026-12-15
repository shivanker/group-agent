// The transport owns the addressing and the lifetime of both capabilities.
// A preflight saves model work after a restart. It never reserves a send.
export type Adapter = {
  media(handle: string): Promise<Buffer>;
  prepareReply?(handle: string): Promise<void>;
  reply(handle: string, text: string, trace: string): Promise<void>;
};

export class InvalidCapability extends Error {}
export class AmbiguousSend extends Error {}
export class AdapterUnavailable extends Error {}
