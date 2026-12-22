// Support policy and upgrade constants shared by the support policy page
// (src/components/SupportTable.astro) and /should-i-upgrade/ (src/lib/upgrade-advice.ts).
// This file has no imports so scripts/test-upgrade-advice.mjs can load it with plain Node.

/**
 * How many minor release lines are supported (artifact-keeper#6951). The newest line gets
 * every fix; the older supported lines get security fixes and severe (S1/S2) bug fixes.
 * There is no time limit inside the window.
 */
export const supportedLines = 3;

/** `supportedLines` in words, for prose ("the three newest minor release lines"). */
export const supportedLinesText = ['zero', 'one', 'two', 'three', 'four', 'five'][supportedLines] ?? String(supportedLines);

/**
 * Web UI versions to pair with the backend: backend 1.12 and later needs web 1.12.0 or later.
 * Web 1.12.2 fixes PDF previews against backend 1.12.7, 1.13.0 and later.
 */
export const webUi = { minimum: '1.12.0', recommended: '1.12.2', neededFromBackend: '1.12.0' };

/**
 * The newest Helm chart and the backend and web versions it deploys by default, which can be
 * older than the current releases. Update it when a new chart ships.
 */
export const helmChart = { version: '1.9.55', backend: '1.13.0', web: '1.12.1' };
