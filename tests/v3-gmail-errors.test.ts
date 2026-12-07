import { describe, expect, test } from 'bun:test';

describe('Gmail sign-in errors', () => {
  test('an expired grant or a token from another OAuth client asks for a new sign-in', async () => {
    const { isReauthError } = await import('../src/lib/server/gmail/errors');
    const oauth = (error: string, status = 400) => ({ response: { status, data: { error } } });
    expect(isReauthError(oauth('invalid_grant'))).toBe(true);
    expect(isReauthError(oauth('unauthorized_client'))).toBe(true);
    expect(isReauthError(oauth('invalid_client'))).toBe(false);
  });
});
