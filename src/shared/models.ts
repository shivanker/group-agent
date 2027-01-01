export type Role = 'smart' | 'quick';
export type ModelFile = { mime: string; data: Buffer; label?: string };
export type Completion = {
  role: Role;
  system: string;
  prompt: string;
  files?: ModelFile[];
  /**
   * Where the prompt may be split, as rising offsets. A later call repeats the text before a
   * cut word for word, so a provider can cache it. The text sent stays the same.
   */
  cuts?: number[];
  /** How long the provider may take. By default callTimeoutMs in gateway.ts. */
  timeoutMs?: number;
};
export type Transcript = {
  text: string;
  segments?: { start: number; end: number; text: string }[];
};
export interface ModelClient {
  complete(request: Completion): Promise<string>;
  transcribe(data: Buffer, mime: string): Promise<Transcript>;
  embed(text: string): Promise<number[]>;
}
