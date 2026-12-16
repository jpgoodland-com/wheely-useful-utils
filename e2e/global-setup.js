// Runs once before the suite: make sure DynamoDB Local is up and has the
// app's tables. Tests never talk to real AWS.
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const { discoverAppRoutes } = require("./routes");

module.exports = async function globalSetup(config) {
  // Same env the web server gets (playwright.config.js), so the two can't drift.
  const serverEnv = config.webServer.env;
  const ENDPOINT = serverEnv.DYNAMODB_ENDPOINT;

  if (!/^http:\/\/(localhost|127\.0\.0\.1|dynamodb-local)(:\d+)?\/?$/.test(ENDPOINT)) {
    throw new Error(`E2E tests only run against DynamoDB Local, not ${ENDPOINT}`);
  }

  // DynamoDB Local answers a bare GET with a 400; any answer means it's up.
  // A container started just before the run (as in CI) can take a few seconds.
  for (let attempt = 1; ; attempt++) {
    try {
      await fetch(ENDPOINT, { signal: AbortSignal.timeout(5_000) });
      break;
    } catch {
      if (attempt === 15) {
        throw new Error(
          `DynamoDB Local is not reachable at ${ENDPOINT}. Start it with:\n  docker compose up -d dynamodb-local`
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  }

  // init-db.mjs is idempotent and exits non-zero on failure, which makes
  // execFileSync throw with its stderr.
  execFileSync(process.execPath, [path.join(__dirname, "..", "scripts", "init-db.mjs")], {
    env: {
      ...process.env,
      AWS_REGION: serverEnv.AWS_REGION,
      AWS_ACCESS_KEY_ID: serverEnv.AWS_ACCESS_KEY_ID,
      AWS_SECRET_ACCESS_KEY: serverEnv.AWS_SECRET_ACCESS_KEY,
      DYNAMODB_ENDPOINT: ENDPOINT,
    },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

  await warmUp(config.projects[0].use.baseURL);
};

// next dev compiles a route on its first request, which stalls the shared dev
// server and broadcasts Fast Refresh rebuilds to every open browser page.
// Discover and compile every page and API route up front, one at a time, with
// distinct client IPs so warming the whole route tree never trips proxy.js's
// per-IP rate limits (e.g. auth-mutate 10/min, api-general 120/min).
async function warmUp(baseURL) {
  const routes = discoverAppRoutes(path.join(__dirname, "..", "app"));
  for (let i = 0; i < routes.length; i++) {
    const ip = `10.0.${Math.floor(i / 250) + 1}.${(i % 250) + 1}`;
    const res = await fetch(new URL(routes[i], baseURL), {
      headers: { "x-forwarded-for": ip },
      redirect: "manual",
      signal: AbortSignal.timeout(120_000),
    });
    // Release the body so ~100 sequential requests don't hold undici buffers.
    await res.body?.cancel();
    // A 5xx here usually means the route failed to compile; say so now
    // instead of leaving it to surface as a confusing test failure later.
    if (res.status >= 500) console.warn(`[e2e warm-up] ${routes[i]} answered ${res.status}`);
  }
}
