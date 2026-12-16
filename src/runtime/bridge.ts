import { readFileSync } from 'node:fs';
// Docker forwards the loopback-only published port from the gateway of this
// single-service bridge. Read Linux's route table without opening a socket.
// Both supported container architectures are little-endian.
const route = readFileSync('/proc/net/route', 'utf8')
  .split('\n')
  .map((line) => line.trim().split(/\s+/))
  .find((fields) => fields[1] === '00000000');
const hex = route?.[2];
if (!hex || !/^[A-Fa-f0-9]{8}$/.test(hex) || hex === '00000000')
  throw new Error('Missing private bridge');
export const gateway = Buffer.from(hex, 'hex').reverse().join('.');
