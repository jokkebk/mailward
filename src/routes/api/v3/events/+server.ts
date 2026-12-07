import { json } from '@sveltejs/kit';
import { getRequiredAccountId } from '$lib/server/utils';
import { openV3Database } from '$lib/server/v3/service';
import { recordUiEvents } from '$lib/server/v3/telemetry';
import type { RequestHandler } from './$types';

/** Page usage batches; sent with sendBeacon too, so the body is read as text. */
export const POST: RequestHandler = async ({ url, request }) => {
  const accountId = getRequiredAccountId(url);
  if (accountId instanceof Response) return accountId;
  let body: { session?: unknown; events?: unknown };
  try { body = JSON.parse(await request.text()); } catch { return json({ error: 'Invalid events' }, { status: 400 }); }
  const sqlite = openV3Database();
  try {
    if (!sqlite.query('SELECT id FROM tokens WHERE id = ?').get(accountId)) return json({ error: 'Account not connected' }, { status: 404 });
    return json({ stored: recordUiEvents(sqlite, accountId, body.session, body.events) });
  } finally { sqlite.close(); }
};
