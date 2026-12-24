import {
  createAlertEmailUnsubscribeToken,
  verifyAlertEmailUnsubscribeToken,
} from '../alert-email-unsubscribe-token.util';
import { createUnsubscribeToken } from '../../summary-emails/unsubscribe-token.util';

const SECRET = 'test-secret';
const MEMBERSHIP = '11111111-2222-3333-4444-555555555555';

describe('alert email unsubscribe token', () => {
  it('round-trips the membership', () => {
    const token = createAlertEmailUnsubscribeToken(MEMBERSHIP, SECRET);
    expect(verifyAlertEmailUnsubscribeToken(token, SECRET)).toBe(MEMBERSHIP);
  });

  it('refuses a token signed with another secret', () => {
    const token = createAlertEmailUnsubscribeToken(MEMBERSHIP, 'other');
    expect(verifyAlertEmailUnsubscribeToken(token, SECRET)).toBeNull();
  });

  it("refuses a summary email's token", () => {
    const token = createUnsubscribeToken(
      { membershipId: MEMBERSHIP, kind: 'personal-daily' },
      SECRET,
    );
    expect(verifyAlertEmailUnsubscribeToken(token, SECRET)).toBeNull();
  });

  it('refuses anything malformed', () => {
    expect(verifyAlertEmailUnsubscribeToken('nope', SECRET)).toBeNull();
    expect(verifyAlertEmailUnsubscribeToken('a.b', SECRET)).toBeNull();
  });
});
