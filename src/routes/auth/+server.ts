import { redirect } from '@sveltejs/kit';
import { generateAuthUrl } from '$lib/server/gmail/oauth';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ url }) => {
	throw redirect(302, generateAuthUrl(url.searchParams.get('account')));
};
