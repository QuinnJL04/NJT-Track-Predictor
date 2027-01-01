// Only for regenerating migrations/003_auth.sql with Better Auth's CLI; the app builds its
// auth in src/lib/auth/server.ts. Point DATABASE_URL at an empty scratch database:
//
//   DATABASE_URL=postgres://... npx auth@1.7.32 generate --config scripts/auth-schema.config.ts
import { Pool } from 'pg';
import { createAuth } from '../src/lib/auth/config';

export const auth = createAuth({
	origin: 'http://localhost:3000',
	secret: 'schema-generation-only-not-a-real-secret',
	database: new Pool({ connectionString: process.env.DATABASE_URL }),
	github: { clientId: 'x', clientSecret: 'x' },
	blockedLogins: '',
	devLogin: true
});
