import { MCP_DEV_OPEN } from '@/lib/server/env';
import { getStore } from '@/lib/server/source';
import { MCP_REQUEST_LIMITS, rateLimiter } from '@/lib/server/rate-limit';
import { devOpenGate, guarded } from '@/lib/mcp/guard';
import { pennTrackMcpHandler } from '@/lib/mcp/server';

// The MCP endpoint, https://<host>/api/mcp (spec mcp-oauth-site.md §3). Streamable HTTP,
// stateless. Until OAuth lands (M2) it is closed unless MCP_DEV_OPEN=1 in development.

export const maxDuration = 30;

const handler = guarded(
	pennTrackMcpHandler(),
	devOpenGate(MCP_DEV_OPEN),
	rateLimiter(getStore(), 'mcp', MCP_REQUEST_LIMITS)
);

export { handler as GET, handler as POST, handler as DELETE };
