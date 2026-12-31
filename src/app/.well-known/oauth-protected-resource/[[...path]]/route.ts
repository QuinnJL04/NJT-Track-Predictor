import { getAuthServer } from '@/lib/auth/server';
import { metadataOptions, protectedResourceMetadata } from '@/lib/auth/metadata';

type Ctx = RouteContext<'/.well-known/oauth-protected-resource/[[...path]]'>;

export async function GET(_req: Request, ctx: Ctx) {
	const { path = [] } = await ctx.params;
	return protectedResourceMetadata(getAuthServer(), path.length ? `/${path.join('/')}` : '');
}

export const OPTIONS = metadataOptions;
