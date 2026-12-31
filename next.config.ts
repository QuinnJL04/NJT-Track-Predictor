import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
	// Prerender everything that doesn't need a request (the header, skeleton and footer) into
	// a static shell, and stream per-request data into <Suspense> slots.
	cacheComponents: true,
	partialPrefetching: true,
	// `next dev` writes managed blocks into an AGENTS.md at the root: version-matched docs
	// pointers (agentRules) and upgrade reminders (agentUpgrade). The repo doesn't track one,
	// so turn both off rather than leave an untracked file in every checkout.
	agentRules: false,
	experimental: {
		agentUpgrade: false
	}
};

export default nextConfig;
