import { readFileSync } from 'node:fs';
import { OperatorError } from './args.ts';
import { modeOf, safeAbsolute } from './layout.ts';

// The installed unit of the first instance keeps its original name.
export const unitName = (instance: string) =>
  instance === 'live' ? 'group-agent-gowa' : 'group-agent-gowa-' + instance;

/** The GOWA adapter's systemd user unit, which binds only this instance's files. */
export function renderUnit(
  instance: string,
  config: Record<string, string>,
  node = process.execPath,
) {
  const root = process.cwd();
  if (modeOf(instance) !== 'live') throw new OperatorError('GOWA is live only.');
  if (!safeAbsolute(root) || !safeAbsolute(node))
    throw new OperatorError(
      'Use a checkout and Node path of letters, digits, dots, dashes and underscores.',
    );
  return readFileSync('deploy/group-agent-gowa.service', 'utf8')
    .replaceAll('@ROOT@', root)
    .replaceAll('@NODE@', node)
    .replaceAll('@INSTANCE@', instance)
    .replaceAll('@GOWA_ENV@', config.GOWA_ENV_FILE || '%h/whatsapp/gowa.env');
}
