// What the review page does by itself when it opens. Pure and client-safe.

/** Opening Mailward checks for new mail when the newest check is older than this. */
export const AUTO_CHECK_AFTER_MS = 15 * 60_000;
/** A run still "running" after this long lost its server; checking again is harmless. */
const STUCK_AFTER_MS = 10 * 60_000;

/**
 * Whether opening the page should start a check without being asked. The first
 * check of an account stays explicit, because it follows setup.
 */
export function autoCheckDue(run: { status: string; started_at: number } | null, now = Date.now()): boolean {
  if (!run) return false;
  if (run.status === 'running') return now - run.started_at > STUCK_AFTER_MS;
  if (run.status !== 'completed') return true;
  return now - run.started_at >= AUTO_CHECK_AFTER_MS;
}

/** Automatic redirects to Google's sign-in back off, so a refused consent cannot loop. */
export const REAUTH_BACKOFF_MS = 3 * 60_000;
export function mayRedirectForAuth(lastRedirectAt: number | null, now = Date.now()): boolean {
  return !lastRedirectAt || now - lastRedirectAt > REAUTH_BACKOFF_MS;
}

const AUTH_ERRORS: Record<string, string> = {
  no_code: 'Google sign-in was cancelled, so Gmail is still disconnected.',
  invalid_tokens: 'Google did not return a lasting sign-in. Reconnect Gmail and allow offline access.',
  auth_failed: 'Gmail sign-in did not finish. Reconnect Gmail to try again.'
};
export const authErrorText = (code: string) => AUTH_ERRORS[code] ?? AUTH_ERRORS.auth_failed;
