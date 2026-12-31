import { afterEach, describe, expect, it, vi } from 'vitest';
import { mcpDevOpen } from './env';

describe('mcpDevOpen', () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.resetModules();
	});

	it('is closed unless MCP_DEV_OPEN=1 outside production', () => {
		expect(mcpDevOpen({})).toBe(false);
		expect(mcpDevOpen({ NODE_ENV: 'development' })).toBe(false);
		expect(mcpDevOpen({ NODE_ENV: 'development', MCP_DEV_OPEN: '' })).toBe(false);
		expect(mcpDevOpen({ NODE_ENV: 'development', MCP_DEV_OPEN: 'true' })).toBe(false);
		expect(mcpDevOpen({ NODE_ENV: 'development', MCP_DEV_OPEN: '1' })).toBe(true);
		expect(mcpDevOpen({ NODE_ENV: 'test', MCP_DEV_OPEN: '1' })).toBe(true);
	});

	it('refuses any value in production', () => {
		expect(mcpDevOpen({ NODE_ENV: 'production' })).toBe(false);
		for (const value of ['1', '0', 'true']) {
			expect(() => mcpDevOpen({ NODE_ENV: 'production', MCP_DEV_OPEN: value })).toThrow(
				/MCP_DEV_OPEN/
			);
		}
	});

	it('stops the server from starting in production', async () => {
		vi.stubEnv('NODE_ENV', 'production');
		vi.stubEnv('MCP_DEV_OPEN', '1');
		vi.resetModules();
		await expect(import('./env')).rejects.toThrow(/MCP_DEV_OPEN/);
	});

	it('reads the flag at startup outside production', async () => {
		vi.stubEnv('NODE_ENV', 'development');
		vi.stubEnv('MCP_DEV_OPEN', '1');
		vi.resetModules();
		expect((await import('./env')).MCP_DEV_OPEN).toBe(true);
	});
});
