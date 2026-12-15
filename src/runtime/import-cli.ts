import { parseArgs } from 'node:util';
import { endpoint, flag, group, run } from './common.ts';
import { importText } from './import.ts';

run(async () => {
  const { values } = parseArgs({
    options: {
      commit: { type: 'boolean' },
      'include-overlaps': { type: 'boolean' },
      'month-first': { type: 'boolean' },
      'offset-minutes': { type: 'string', default: '0' },
    },
  });
  let length = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > 32 * 1024 * 1024) throw new Error('Export too large');
    chunks.push(chunk);
  }
  if (!length) throw new Error('Expected a text export on standard input');
  const report = await importText(
    new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks)),
    {
      groupId: group,
      offsetMinutes: Number(values['offset-minutes']),
      dayFirst: !values['month-first'],
      includeOverlaps: !!values['include-overlaps'],
      commit: !!values.commit,
      fetchImportedLinks: flag('FETCH_IMPORTED_LINKS'),
      gate: endpoint('gate-adapter', 'import'),
      core: endpoint('core', 'import'),
    },
  );
  console.log(JSON.stringify(report, null, 2));
});
