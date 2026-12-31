import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

/**
 * Departure rows, whichever layout is showing: the card list on phones, the table on wider
 * screens. The hidden one is display: none, so role queries skip it.
 */
const rows = (page: Page) =>
	page
		.getByRole('list', { name: 'Departures' })
		.getByRole('listitem')
		.or(
			page
				.getByRole('table', { name: 'Departures' })
				.getByRole('row')
				.filter({ has: page.getByRole('cell') })
		);
const banner = (page: Page) => page.getByRole('status').filter({ hasText: 'Connection lost' });

/**
 * Load the board and wait for the client to take over. The board store only opens its
 * stream once the page has hydrated, so that request is the signal the UI is live.
 */
async function openBoard(page: Page) {
	const hydrated = page.waitForRequest(
		(req) => new URL(req.url()).pathname === '/api/board/stream'
	);
	await page.goto('/');
	await hydrated;
}

test('renders departures without horizontal scroll', async ({ page }) => {
	await openBoard(page);
	await expect(rows(page).first()).toBeVisible();
	expect(await rows(page).count()).toBeGreaterThan(1);

	const { scrollWidth, clientWidth } = await page.evaluate(() => ({
		scrollWidth: document.documentElement.scrollWidth,
		clientWidth: document.documentElement.clientWidth
	}));
	expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
});

test('time window filters rows and survives a reload', async ({ page }) => {
	await openBoard(page);
	const picker = page.getByRole('radiogroup', { name: 'Time window' });

	const counts: Record<string, number> = {};
	for (const label of ['30 min', '2 hr', '1 hr']) {
		const option = picker.getByRole('radio', { name: label });
		await option.click();
		await expect(option).toHaveAttribute('aria-checked', 'true');
		counts[label] = await rows(page).count();
	}
	expect(counts['30 min']).toBeLessThan(counts['2 hr']);
	expect(counts['30 min']).toBeLessThanOrEqual(counts['1 hr']);
	expect(counts['1 hr']).toBeLessThanOrEqual(counts['2 hr']);

	await picker.getByRole('radio', { name: '2 hr' }).click();
	expect(await page.evaluate(() => localStorage.getItem('penn-track:window'))).toBe('120');

	await openBoard(page);
	await expect(picker.getByRole('radio', { name: '2 hr' })).toHaveAttribute('aria-checked', 'true');
	await expect(rows(page)).toHaveCount(counts['2 hr']);
});

test('posted and predicted tracks look different', async ({ page }) => {
	await openBoard(page);
	// The 2 hr window always holds both: tracks post about 12 minutes out.
	await page.getByRole('radio', { name: '2 hr' }).click();

	const posted = page.locator('[data-track="posted"]:visible');
	const predicted = page.locator('[data-track="predicted"]:visible');
	await expect(posted.first()).toBeVisible();
	await expect(predicted.first()).toBeVisible();

	for (const badge of await posted.all()) await expect(badge).toContainText('Trk');
	for (const badge of await predicted.all()) {
		await expect(badge).toContainText('likely');
		await expect(badge).not.toContainText('Trk');
		await expect(badge).toHaveCSS('border-top-style', 'dashed');
		await expect(badge).toHaveAttribute('aria-label', /^Likely track .*not yet posted/);
	}
	// Solid fill for posted, none for predicted.
	await expect(posted.first()).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
	await expect(predicted.first()).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
});

test('labels timetable rows "Scheduled" and keeps their track badge', async ({ page }) => {
	const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
	const row = {
		trainNumber: '7871',
		line: 'Northeast Corridor Line',
		lineCode: 'NE',
		lineColor: '#F7505E',
		destination: 'Trenton',
		track: { kind: 'predicted', tracks: [{ track: '3', p: 0.7 }] }
	};
	const snapshot = {
		station: 'NY',
		fetchedAt: new Date().toISOString(),
		departures: [
			{ ...row, id: 'live-1', departsAt: at(10), status: 'on_time', source: 'live' },
			{ ...row, id: 'sched-1', departsAt: at(90), status: 'scheduled', source: 'schedule' }
		]
	};
	await page.route('**/api/board/stream', (route) =>
		route.fulfill({
			contentType: 'text/event-stream',
			body: `data: ${JSON.stringify(snapshot)}\n\n`
		})
	);
	await openBoard(page);
	await page.getByRole('radio', { name: '2 hr' }).click();

	await expect(rows(page)).toHaveCount(2);
	const scheduled = rows(page).nth(1);
	await expect(scheduled.getByText('Scheduled', { exact: true })).toBeVisible();
	await expect(scheduled.locator('[data-track="predicted"]')).toContainText('likely');
	await expect(rows(page).first().getByText('Scheduled', { exact: true })).toHaveCount(0);
});

test('falls back to polling when the stream is blocked', async ({ page }) => {
	await page.route('**/api/board/stream', (route) => route.abort());
	const polled = page.waitForRequest((req) => new URL(req.url()).pathname === '/api/board', {
		timeout: 15_000
	});
	await page.goto('/');
	const res = await (await polled).response();
	expect(res?.ok()).toBe(true);
	await expect(banner(page)).toBeHidden();
});

test('shows a dismissible banner when the board is unreachable', async ({ page }) => {
	await page.route('**/api/board**', (route) => route.abort());
	await page.goto('/');

	await expect(banner(page)).toBeVisible({ timeout: 10_000 });
	await banner(page).getByRole('button', { name: 'Dismiss' }).click();
	await expect(banner(page)).toBeHidden();
});

test('says when the data may not be real time', async ({ page }) => {
	await page.clock.install();
	// Only the server-rendered snapshot ever arrives, so it can only get older.
	await page.route('**/api/board**', (route) => route.abort());
	await openBoard(page);
	const stale = page.getByRole('status').filter({ hasText: 'may not be real time' });
	await expect(rows(page).first()).toBeVisible();
	await expect(stale).toBeHidden();

	await page.clock.fastForward('01:10');
	await expect(stale).toHaveText('Information may not be real time');
});

test('shows the disclaimer footer', async ({ page }) => {
	await page.goto('/');
	const footer = page.locator('footer');
	await expect(footer).toContainText('Not affiliated with NJ Transit');
	await expect(footer).toContainText('may be inaccurate, incomplete or delayed');
	await expect(footer).toContainText("“Likely” tracks are this site's estimates");
	await expect(footer.getByRole('link', { name: /Connect an agent/ })).toHaveAttribute(
		'href',
		'/connect'
	);
});

test('header shows the clock, connection state and data age', async ({ page }) => {
	await openBoard(page);
	const header = page.getByRole('banner');
	await expect(header.getByRole('heading', { name: 'NY Penn Station' })).toBeVisible();
	await expect(header.getByText(/^Time now \d{1,2}:\d{2}:\d{2} (AM|PM)$/)).toBeVisible();
	await expect(header.getByText('Live', { exact: true })).toBeVisible();
	await expect(header.getByText(/^updated \d+ s ago$/)).toBeAttached();
});

test('desktop shows a real table with column headers', async ({ page }, testInfo) => {
	test.skip(testInfo.project.name !== 'desktop', 'phones get the card list');
	await openBoard(page);
	const table = page.getByRole('table', { name: 'Departures' });
	await expect(table).toBeVisible();
	await expect(table.getByRole('columnheader')).toHaveText([
		'Time',
		'Train',
		'Line',
		'To',
		'Status',
		'Track'
	]);
	await expect(page.getByRole('list', { name: 'Departures' })).toBeHidden();
});

test('dark by default; the light theme sticks across a reload', async ({ page }) => {
	await openBoard(page);
	const html = page.locator('html');
	await expect(html).toHaveAttribute('data-theme', 'dark');

	await page.getByRole('button', { name: 'Switch to light theme' }).click();
	await expect(html).toHaveAttribute('data-theme', 'light');

	await openBoard(page);
	await expect(html).toHaveAttribute('data-theme', 'light');
	await expect(page.getByRole('button', { name: 'Switch to dark theme' })).toBeVisible();
});

for (const theme of ['dark', 'light'] as const) {
	test(`no accessibility violations (${theme})`, async ({ page }) => {
		await page.addInitScript((t) => localStorage.setItem('penn-track:theme', t), theme);
		await openBoard(page);
		await page.getByRole('radio', { name: '2 hr' }).click();
		await expect(rows(page).first()).toBeVisible();

		const { violations } = await new AxeBuilder({ page })
			.withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
			.analyze();
		expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(' | ')}`)).toEqual(
			[]
		);
	});
}
