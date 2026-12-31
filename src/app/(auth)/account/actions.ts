'use server';

import { headers } from 'next/headers';
import { revalidatePath } from 'next/cache';
import { getAuthServer, isConfigured } from '@/lib/auth/server';

/** Revokes one connected client for the signed-in user. */
export async function revokeClient(formData: FormData): Promise<void> {
	const server = getAuthServer();
	if (!isConfigured(server)) return;
	const session = await server.auth.api.getSession({ headers: await headers() });
	const clientId = formData.get('clientId');
	if (!session || typeof clientId !== 'string') return;
	await server.grants.revoke(session.user.id, clientId);
	revalidatePath('/account');
}
