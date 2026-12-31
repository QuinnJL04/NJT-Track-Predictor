import { getAuthServer } from '@/lib/auth/server';
import { authorizationServerMetadata, metadataOptions } from '@/lib/auth/metadata';

type Ctx = RouteContext<'/.well-known/oauth-authorization-server/[[...path]]'>;

export async function GET(req: Request, ctx: Ctx) {
	const { path = [] } = await ctx.params;
	return authorizationServerMetadata(getAuthServer(), req, path.length ? `/${path.join('/')}` : '');
}

export const OPTIONS = metadataOptions;
