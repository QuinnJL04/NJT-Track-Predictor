-- Sign-in and OAuth for the MCP server (docs/archive/mcp-oauth-site.md §4.5): Better Auth's core
-- tables (user, session, account, verification), the JWT plugin's signing keys (jwks) and
-- the MCP / OAuth Provider plugin's clients, resources, tokens and consents.
--
-- Generated with Better Auth 1.7.32's CLI from src/lib/auth/config.ts, then reviewed:
--   npx auth@1.7.32 generate --config scripts/auth-schema.config.ts
-- Changes from the generated SQL: IF NOT EXISTS everywhere (safe to re-run, like 001/002)
-- and one statement per table, wrapped in a transaction.
--
-- What is stored, and how: OAuth refresh tokens and any opaque access tokens are stored as
-- hashes; client secrets are hashed; jwks.privateKey is encrypted with BETTER_AUTH_SECRET.
-- JWT access tokens are never stored. account.accessToken holds the GitHub token from
-- sign-in, encrypted (only used to read the profile). user.githubLogin is the login the allowlist
-- (AUTH_ALLOWED_GITHUB_LOGINS) is checked against.
--
-- Apply: psql "$DATABASE_URL" -f migrations/003_auth.sql

BEGIN;

CREATE TABLE IF NOT EXISTS "user" (
	"id" text not null primary key,
	"name" text not null,
	"email" text not null unique,
	"emailVerified" boolean not null,
	"image" text,
	"createdAt" timestamptz default CURRENT_TIMESTAMP not null,
	"updatedAt" timestamptz default CURRENT_TIMESTAMP not null,
	"githubLogin" text
);

CREATE TABLE IF NOT EXISTS "session" (
	"id" text not null primary key,
	"expiresAt" timestamptz not null,
	"token" text not null unique,
	"createdAt" timestamptz default CURRENT_TIMESTAMP not null,
	"updatedAt" timestamptz not null,
	"ipAddress" text,
	"userAgent" text,
	"userId" text not null references "user" ("id") on delete cascade
);

CREATE TABLE IF NOT EXISTS "account" (
	"id" text not null primary key,
	"accountId" text not null,
	"providerId" text not null,
	"userId" text not null references "user" ("id") on delete cascade,
	"accessToken" text,
	"refreshToken" text,
	"idToken" text,
	"accessTokenExpiresAt" timestamptz,
	"refreshTokenExpiresAt" timestamptz,
	"scope" text,
	"password" text,
	"createdAt" timestamptz default CURRENT_TIMESTAMP not null,
	"updatedAt" timestamptz not null
);

CREATE TABLE IF NOT EXISTS "verification" (
	"id" text not null primary key,
	"identifier" text not null,
	"value" text not null,
	"expiresAt" timestamptz not null,
	"createdAt" timestamptz default CURRENT_TIMESTAMP not null,
	"updatedAt" timestamptz default CURRENT_TIMESTAMP not null
);

CREATE TABLE IF NOT EXISTS "jwks" (
	"id" text not null primary key,
	"publicKey" text not null,
	"privateKey" text not null,
	"createdAt" timestamptz not null,
	"expiresAt" timestamptz,
	"alg" text,
	"crv" text
);

CREATE TABLE IF NOT EXISTS "oauthClient" (
	"id" text not null primary key,
	"clientId" text not null unique,
	"clientSecret" text,
	"clientDiscoveryId" text,
	"disabled" boolean,
	"skipConsent" boolean,
	"enableEndSession" boolean,
	"subjectType" text,
	"scopes" jsonb,
	"clientCredentialsScopes" jsonb,
	"userId" text references "user" ("id") on delete cascade,
	"createdAt" timestamptz,
	"updatedAt" timestamptz,
	"name" text,
	"uri" text,
	"icon" text,
	"contacts" jsonb,
	"tos" text,
	"policy" text,
	"softwareId" text,
	"softwareVersion" text,
	"softwareStatement" text,
	"redirectUris" jsonb not null,
	"postLogoutRedirectUris" jsonb,
	"backchannelLogoutUri" text,
	"backchannelLogoutSessionRequired" boolean,
	"tokenEndpointAuthMethod" text,
	"applicationType" text,
	"jwks" text,
	"jwksUri" text,
	"grantTypes" jsonb,
	"responseTypes" jsonb,
	"requirePKCE" boolean,
	"dpopBoundAccessTokens" boolean,
	"referenceId" text,
	"metadata" jsonb
);

CREATE TABLE IF NOT EXISTS "oauthResource" (
	"id" text not null primary key,
	"identifier" text not null unique,
	"name" text not null,
	"accessTokenTtl" integer,
	"refreshTokenTtl" integer,
	"signingAlgorithm" text,
	"signingKeyId" text,
	"allowedScopes" jsonb,
	"customClaims" jsonb,
	"dpopBoundAccessTokensRequired" boolean,
	"disabled" boolean,
	"createdAt" timestamptz,
	"updatedAt" timestamptz,
	"policyVersion" integer,
	"metadata" jsonb
);

CREATE TABLE IF NOT EXISTS "oauthClientResource" (
	"id" text not null primary key,
	"clientId" text not null references "oauthClient" ("clientId") on delete cascade,
	"resourceId" text not null references "oauthResource" ("identifier") on delete cascade,
	"metadata" jsonb,
	"createdAt" timestamptz
);

CREATE TABLE IF NOT EXISTS "oauthRefreshToken" (
	"id" text not null primary key,
	"token" text not null unique,
	"clientId" text not null references "oauthClient" ("clientId") on delete cascade,
	"sessionId" text references "session" ("id") on delete set null,
	"userId" text not null references "user" ("id") on delete cascade,
	"referenceId" text,
	"authorizationCodeId" text,
	"resources" jsonb,
	"requestedUserInfoClaims" jsonb,
	"expiresAt" timestamptz not null,
	"createdAt" timestamptz not null,
	"revoked" timestamptz,
	"rotatedAt" timestamptz,
	"rotationReplayResponse" text,
	"rotationReplayExpiresAt" timestamptz,
	"authTime" timestamptz,
	"confirmation" jsonb,
	"scopes" jsonb not null
);

CREATE TABLE IF NOT EXISTS "oauthAccessToken" (
	"id" text not null primary key,
	"token" text not null unique,
	"clientId" text not null references "oauthClient" ("clientId") on delete cascade,
	"sessionId" text references "session" ("id") on delete set null,
	"userId" text references "user" ("id") on delete cascade,
	"referenceId" text,
	"authorizationCodeId" text,
	"resources" jsonb,
	"requestedUserInfoClaims" jsonb,
	"refreshId" text references "oauthRefreshToken" ("id") on delete cascade,
	"expiresAt" timestamptz not null,
	"createdAt" timestamptz not null,
	"revoked" timestamptz,
	"confirmation" jsonb,
	"scopes" jsonb not null
);

CREATE TABLE IF NOT EXISTS "oauthConsent" (
	"id" text not null primary key,
	"clientId" text not null references "oauthClient" ("clientId") on delete cascade,
	"userId" text references "user" ("id") on delete cascade,
	"referenceId" text,
	"resources" jsonb,
	"requestedUserInfoClaims" jsonb,
	"scopes" jsonb not null,
	"createdAt" timestamptz not null,
	"updatedAt" timestamptz not null
);

CREATE TABLE IF NOT EXISTS "oauthClientAssertion" (
	"id" text not null primary key,
	"expiresAt" timestamptz not null
);

CREATE INDEX IF NOT EXISTS "session_userId_idx" ON "session" ("userId");

CREATE INDEX IF NOT EXISTS "account_userId_idx" ON "account" ("userId");

CREATE INDEX IF NOT EXISTS "verification_identifier_idx" ON "verification" ("identifier");

CREATE INDEX IF NOT EXISTS "oauthClient_userId_idx" ON "oauthClient" ("userId");

CREATE INDEX IF NOT EXISTS "oauthClientResource_clientId_idx" ON "oauthClientResource" ("clientId");

CREATE INDEX IF NOT EXISTS "oauthClientResource_resourceId_idx" ON "oauthClientResource" ("resourceId");

CREATE INDEX IF NOT EXISTS "oauthRefreshToken_clientId_idx" ON "oauthRefreshToken" ("clientId");

CREATE INDEX IF NOT EXISTS "oauthRefreshToken_sessionId_idx" ON "oauthRefreshToken" ("sessionId");

CREATE INDEX IF NOT EXISTS "oauthRefreshToken_userId_idx" ON "oauthRefreshToken" ("userId");

CREATE INDEX IF NOT EXISTS "oauthRefreshToken_authorizationCodeId_idx" ON "oauthRefreshToken" ("authorizationCodeId");

CREATE INDEX IF NOT EXISTS "oauthAccessToken_clientId_idx" ON "oauthAccessToken" ("clientId");

CREATE INDEX IF NOT EXISTS "oauthAccessToken_sessionId_idx" ON "oauthAccessToken" ("sessionId");

CREATE INDEX IF NOT EXISTS "oauthAccessToken_userId_idx" ON "oauthAccessToken" ("userId");

CREATE INDEX IF NOT EXISTS "oauthAccessToken_authorizationCodeId_idx" ON "oauthAccessToken" ("authorizationCodeId");

CREATE INDEX IF NOT EXISTS "oauthAccessToken_refreshId_idx" ON "oauthAccessToken" ("refreshId");

CREATE INDEX IF NOT EXISTS "oauthConsent_clientId_idx" ON "oauthConsent" ("clientId");

CREATE INDEX IF NOT EXISTS "oauthConsent_userId_idx" ON "oauthConsent" ("userId");

CREATE UNIQUE INDEX IF NOT EXISTS "oauthClientResource_clientId_resourceId_uidx" ON "oauthClientResource" ("clientId", "resourceId");

COMMIT;
