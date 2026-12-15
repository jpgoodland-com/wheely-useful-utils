// Allowlisted platform-admin emails for the e2e run, one per worker (see the
// mfaAdmin fixture in fixtures.js). No Playwright imports: playwright.config.js
// loads this to build ADMIN_EMAILS for the dev server.
// OAuth sign-up derives the username from the first 20 characters of the
// email, so the worker and run come first: a shared prefix would make
// parallel workers race for the same username.
const MFA_ADMIN_POOL = 200;
const mfaAdminEmail = (workerIndex) => `e2e-w${workerIndex}-${process.env.E2E_RUN_ID}-mfa-admin@example.com`;

module.exports = { MFA_ADMIN_POOL, mfaAdminEmail };
