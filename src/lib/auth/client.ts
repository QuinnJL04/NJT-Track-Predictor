import { createAuthClient } from 'better-auth/react';
import { oauthProviderClient } from '@better-auth/oauth-provider/client';

// The browser side of Better Auth. oauthProviderClient sends the page's signed OAuth query
// with each POST, so signing in or answering consent mid-authorization continues the flow,
// and Better Auth's redirect responses move the browser on by themselves.
export const authClient = createAuthClient({
	basePath: '/api/auth',
	plugins: [oauthProviderClient()]
});
