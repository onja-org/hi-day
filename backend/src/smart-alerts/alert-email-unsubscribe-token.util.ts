import { createHmac, timingSafeEqual } from 'crypto';

/** Its own purpose, so a summary email's token can never stop alert
 * emails, nor the other way round. */
const PURPOSE = 'smart-alert-email-unsubscribe:v1';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sign(membershipId: string, secret: string): Buffer {
  return createHmac('sha256', secret)
    .update(`${PURPOSE}|${membershipId}`)
    .digest();
}

/**
 * The "Stop these alerts" link's token. It never expires — an old email's
 * link should still work — and can only ever switch the alert email *off*,
 * so there is nothing for someone holding it to gain.
 */
export function createAlertEmailUnsubscribeToken(
  membershipId: string,
  secret: string,
): string {
  return `${membershipId}.${sign(membershipId, secret).toString('base64url')}`;
}

/** The Membership it stops, or `null` for anything not signed by us. */
export function verifyAlertEmailUnsubscribeToken(
  token: string,
  secret: string,
): string | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [membershipId, signature] = parts;
  if (!UUID.test(membershipId)) return null;
  const expected = sign(membershipId, secret);
  const given = Buffer.from(signature, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return null;
  }
  return membershipId;
}
