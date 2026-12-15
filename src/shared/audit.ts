export type AuditRecord = {
  id: number;
  time: number;
  trace: string;
  component: 'core' | 'adapter' | 'gate';
  operation: string;
  provider: string | null;
  model: string | null;
  destination: string;
  method: string;
  decision: 'allowed' | 'blocked' | 'failed';
  reason: string;
  status: number | null;
  durationMs: number;
  bytesIn: number;
  bytesOut: number;
  source: string | null;
};
export type AuditEntry = Omit<AuditRecord, 'id'>;
