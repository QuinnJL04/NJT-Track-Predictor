import { afterEach, describe, expect, it, vi } from 'vitest';
import { devOnlyFlag } from './env';

// AUTH_DEV_LOGIN signs in without GitHub. It must never work in production (spec
// docs/archive/mcp-oauth-site.md §4.5, §10): any value there stops the server from starting.

describe('devOnlyFlag (AUTH_DEV_LOGIN)', () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.resetModules();
	});

	it('is off unless set to 1 outside production', () => {
		const flag = (env: Record<string, string>) => devOnlyFlag('AUTH_DEV_LOGIN', env);
		expect(flag({})).toBe(false);
		expect(flag({ NODE_ENV: 'development' })).toBe(false);
		expect(flag({ NODE_ENV: 'development', AUTH_DEV_LOGIN: '' })).toBe(false);
		expect(flag({ NODE_ENV: 'development', AUTH_DEV_LOGIN: 'true' })).toBe(false);
		expect(flag({ NODE_ENV: 'development', AUTH_DEV_LOGIN: '1' })).toBe(true);
		expect(flag({ NODE_ENV: 'test', AUTH_DEV_LOGIN: '1' })).toBe(true);
	});

	it('refuses any value in production', () => {
		expect(devOnlyFlag('AUTH_DEV_LOGIN', { NODE_ENV: 'production' })).toBe(false);
		for (const value of ['1', '0', 'true']) {
			expect(() =>
				devOnlyFlag('AUTH_DEV_LOGIN', { NODE_ENV: 'production', AUTH_DEV_LOGIN: value })
			).toThrow(/AUTH_DEV_LOGIN is for local development only/);
		}
	});

	it('stops the server from starting in production', async () => {
		vi.stubEnv('NODE_ENV', 'production');
		vi.stubEnv('AUTH_DEV_LOGIN', '1');
		vi.resetModules();
		await expect(import('./env')).rejects.toThrow(/AUTH_DEV_LOGIN/);
	});

	it('reads the flag at startup outside production', async () => {
		vi.stubEnv('NODE_ENV', 'development');
		vi.stubEnv('AUTH_DEV_LOGIN', '1');
		vi.resetModules();
		expect((await import('./env')).AUTH_DEV_LOGIN).toBe(true);
	});
});
