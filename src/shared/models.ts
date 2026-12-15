export type Role = 'smart' | 'quick';
export type ModelFile = { mime: string; data: Buffer; label?: string };
export type Completion = { role: Role; system: string; prompt: string; files?: ModelFile[] };
export type Transcript = {
  text: string;
  segments?: { start: number; end: number; text: string }[];
};
export interface ModelClient {
  complete(request: Completion): Promise<string>;
  transcribe(data: Buffer, mime: string): Promise<Transcript>;
  embed(text: string): Promise<number[]>;
}
