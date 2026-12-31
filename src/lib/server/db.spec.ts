import { describe, expect, it } from 'vitest';
import { isLocalDatabase } from './db';

describe('isLocalDatabase', () => {
	it('is true for a Postgres on this machine', () => {
		expect(isLocalDatabase('postgresql://u:p@127.0.0.1:54329/penntrack')).toBe(true);
		expect(isLocalDatabase('postgres://u:p@localhost/penntrack')).toBe(true);
		expect(isLocalDatabase('postgresql://u:p@[::1]:5432/penntrack')).toBe(true);
	});

	it('keeps Neon and anything else on the HTTP driver', () => {
		expect(
			isLocalDatabase('postgresql://u:p@ep-x-123.us-east-2.aws.neon.tech/neondb?sslmode=require')
		).toBe(false);
		expect(isLocalDatabase('postgresql://u:p@db.example.com/x')).toBe(false);
		expect(isLocalDatabase('not a url')).toBe(false);
	});
});
