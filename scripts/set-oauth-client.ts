/**
 * Installs a Google OAuth client from the console's "Download JSON" file:
 * writes GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET into .env (backing up the
 * old file to .env.bak-<time>), keeps a private copy of the JSON in
 * ~/.config/mailward/oauth-client.json and removes the download. Prints only
 * non-secret facts. Restart the dev server afterwards.
 *
 *   bun run scripts/set-oauth-client.ts ~/Downloads/client_secret_….json
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

const file = process.argv[2];
if (!file) throw new Error('Usage: bun run scripts/set-oauth-client.ts <client_secret.json>');
const json = JSON.parse(readFileSync(file, 'utf8'));
const client = json.web ?? json.installed;
if (!client?.client_id || !client?.client_secret) throw new Error('Not an OAuth client JSON');
const redirect = 'http://localhost:4873/auth/callback';
if (!json.web || !client.redirect_uris?.includes(redirect)) throw new Error(`Expected a Web client with redirect URI ${redirect}`);

const envPath = '.env';
const lines = existsSync(envPath) ? readFileSync(envPath, 'utf8').split('\n') : [];
const set = (key: string, value: string) => {
  const i = lines.findIndex((l) => l.startsWith(`${key}=`));
  if (i >= 0) lines[i] = `${key}=${value}`; else lines.splice(lines.at(-1) === '' ? lines.length - 1 : lines.length, 0, `${key}=${value}`);
};
if (existsSync(envPath)) copyFileSync(envPath, `${envPath}.bak-${Date.now()}`);
set('GOOGLE_CLIENT_ID', client.client_id);
set('GOOGLE_CLIENT_SECRET', client.client_secret);
writeFileSync(envPath, lines.join('\n'), { mode: 0o600 });

const dir = join(homedir(), '.config', 'mailward');
mkdirSync(dir, { recursive: true, mode: 0o700 });
const kept = join(dir, 'oauth-client.json');
renameSync(file, kept);
chmodSync(kept, 0o600);
if (existsSync(file)) unlinkSync(file);
console.log(`Installed OAuth client of project ${client.project_id} into .env; JSON kept at ${kept}. Restart the dev server.`);
