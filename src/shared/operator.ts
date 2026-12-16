import { createHmac } from 'node:crypto';

// An edited group setting must not silently authorize work in a core still
// serving the previous group. Avoid transmitting the group or key in the body.
export function operatorToken(secret: string, group: string) {
  return createHmac('sha256', secret)
    .update('operator/v1/' + group)
    .digest('hex');
}
