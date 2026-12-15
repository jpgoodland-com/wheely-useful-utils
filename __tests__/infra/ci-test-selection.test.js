/**
 * Unit and manifest-completeness tests for change-based CI test selection.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  DEFAULT_MANIFEST_PATH,
  matchGlob,
  loadManifest,
  matchAreasForFile,
  classifyChanges,
  formatGithubOutputs,
  formatSummaryMarkdown,
  runCli,
} = require("../../ci/select-tests");

const REPO_ROOT = path.resolve(__dirname, "../..");

function walkFiles(dirRelative) {
  const root = path.join(REPO_ROOT, dirRelative);
  const out = [];
  function visit(current) {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        visit(full);
      } else if (entry.isFile()) {
        out.push(path.relative(REPO_ROOT, full).replace(/\\/g, "/"));
      }
    }
  }
  visit(root);
  return out.sort();
}

describe("ci/select-tests glob matcher", () => {
  it("matches exact files, single-segment wildcards, and recursive globs", () => {
    expect(matchGlob("README.md", "README.md")).toBe(true);
    expect(matchGlob("README.md", "docs/README.md")).toBe(false);
    expect(matchGlob("docs/**", "docs/accessibility.md")).toBe(true);
    expect(matchGlob("docs/**", "docs/design/example.md")).toBe(true);
    expect(matchGlob("docs/**", "other/docs/a.md")).toBe(false);
    expect(matchGlob("__tests__/infra/terraform-*.test.js", "__tests__/infra/terraform-security.test.js")).toBe(true);
    expect(matchGlob("__tests__/infra/terraform-*.test.js", "__tests__/infra/deploy-gates.test.js")).toBe(false);
    expect(matchGlob("public/*.svg", "public/globe.svg")).toBe(true);
    expect(matchGlob("public/*.svg", "public/nested/globe.svg")).toBe(false);
    expect(matchGlob("app/**/page.js", "app/page.js")).toBe(true);
    expect(matchGlob("app/**/page.js", "app/features/wheel/[id]/page.js")).toBe(true);
    expect(matchGlob("lib/coin?.js", "lib/coinA.js")).toBe(true);
    expect(matchGlob("lib/coin?.js", "lib/coinAB.js")).toBe(false);
  });

  it("normalizes Windows separators and leading ./", () => {
    expect(matchGlob("lib/capacity/**", ".\\lib\\capacity\\dates.js")).toBe(true);
    expect(matchGlob("./docs/**", "docs/design/example.md")).toBe(true);
  });
});

describe("ci/test-map.json manifest completeness and integrity", () => {
  const manifest = loadManifest(DEFAULT_MANIFEST_PATH);

  it("maps every file in app/, components/, and lib/ to at least one manifest entry", () => {
    const unmapped = [];
    for (const dir of ["app", "components", "lib"]) {
      for (const file of walkFiles(dir)) {
        if (matchAreasForFile(file, manifest).length === 0) {
          unmapped.push(file);
        }
      }
    }
    expect(unmapped).toEqual([]);
  });

  it("references only existing integration and e2e spec files", () => {
    for (const [name, area] of Object.entries(manifest.areas)) {
      if (area.full === true) continue;
      for (const spec of [...area.integration, ...area.e2e]) {
        const abs = path.join(REPO_ROOT, spec);
        expect({ area: name, spec, exists: fs.existsSync(abs) }).toEqual({
          area: name,
          spec,
          exists: true,
        });
      }
    }
  });

  it("covers every integration test and Playwright spec on disk in at least one area", () => {
    const referencedIntegration = new Set();
    const referencedE2e = new Set();
    for (const area of Object.values(manifest.areas)) {
      if (area.full === true) continue;
      for (const s of area.integration) referencedIntegration.add(s);
      for (const s of area.e2e) referencedE2e.add(s);
    }

    const diskIntegration = walkFiles("__tests__/integration").filter((f) => f.endsWith(".test.js"));
    const diskE2e = walkFiles("e2e").filter((f) => f.endsWith(".spec.js"));

    expect(diskIntegration.filter((f) => !referencedIntegration.has(f))).toEqual([]);
    expect(diskE2e.filter((f) => !referencedE2e.has(f))).toEqual([]);
  });

  it("maps every e2e file (specs, fixtures, helpers, README) to at least one area", () => {
    const unmapped = walkFiles("e2e").filter((f) => matchAreasForFile(f, manifest).length === 0);
    expect(unmapped).toEqual([]);
  });
});

describe("ci/select-tests classification rules", () => {
  const manifest = loadManifest(DEFAULT_MANIFEST_PATH);

  it("classifies docs-only PRs to skip Jest, integration, and Playwright", () => {
    const res = classifyChanges({
      eventName: "pull_request",
      changedFiles: ["README.md", "docs/accessibility.md", "e2e/README.md"],
      manifest,
    });
    expect(res).toMatchObject({
      mode: "docs-only",
      runJest: false,
      runIntegration: false,
      integrationSpecs: [],
      runE2e: false,
      e2eSpecs: [],
      matchedAreas: ["docs"],
    });
  });

  it("classifies terraform-only PRs to run Jest and skip integration and Playwright", () => {
    const pureTf = classifyChanges({
      eventName: "pull_request",
      changedFiles: ["terraform/ecs.tf", "terraform/monitoring.tf"],
      manifest,
    });
    expect(pureTf).toMatchObject({
      mode: "terraform-only",
      runJest: true,
      runIntegration: false,
      integrationSpecs: [],
      runE2e: false,
      e2eSpecs: [],
      matchedAreas: ["terraform"],
    });

    const tfWithTests = classifyChanges({
      eventName: "pull_request",
      changedFiles: ["terraform/ecs.tf", "__tests__/infra/terraform-security.test.js"],
      manifest,
    });
    expect(tfWithTests).toMatchObject({
      mode: "terraform-only",
      runJest: true,
      runIntegration: false,
      integrationSpecs: [],
      runE2e: false,
      e2eSpecs: [],
    });
  });

  it("selects only the impacted feature's integration and Playwright specs for a single-feature PR", () => {
    const coin = classifyChanges({
      eventName: "pull_request",
      changedFiles: ["app/features/coin-flip/page.js", "lib/coinToss.js"],
      manifest,
    });
    expect(coin).toMatchObject({
      mode: "selected",
      runJest: true,
      runIntegration: true,
      integrationSpecs: ["__tests__/integration/coin-dynamodb.test.js"],
      runE2e: true,
      e2eSpecs: ["e2e/coin-flip.spec.js"],
      matchedAreas: ["coin-flip"],
    });

    const wheel = classifyChanges({
      eventName: "pull_request",
      changedFiles: ["components/WheelSpinner.js", "public/hosts/bob.json"],
      manifest,
    });
    expect(wheel).toMatchObject({
      mode: "selected",
      runJest: true,
      runIntegration: true,
      integrationSpecs: [
        "__tests__/integration/access-dynamodb.test.js",
        "__tests__/integration/migrate-sharing.test.js",
      ],
      runE2e: true,
      e2eSpecs: ["e2e/wheel.spec.js"],
    });

    const capacity = classifyChanges({
      eventName: "pull_request",
      changedFiles: ["lib/capacity/dates.js", "components/capacity/CapacityGrid.js"],
      manifest,
    });
    expect(capacity).toMatchObject({
      mode: "selected",
      runJest: true,
      runIntegration: true,
      integrationSpecs: [
        "__tests__/integration/access-dynamodb.test.js",
        "__tests__/integration/capacity-dynamodb.test.js",
      ],
      runE2e: true,
      e2eSpecs: ["e2e/capacity-planner.spec.js"],
    });

    const orgs = classifyChanges({
      eventName: "pull_request",
      changedFiles: ["lib/orgs/details.js", "app/settings/organizations/[orgId]/page.js"],
      manifest,
    });
    expect(orgs).toMatchObject({
      mode: "selected",
      runJest: true,
      runIntegration: true,
      integrationSpecs: [
        "__tests__/integration/access-dynamodb.test.js",
        "__tests__/integration/orgs-dynamodb.test.js",
      ],
      runE2e: true,
      e2eSpecs: ["e2e/orgs.spec.js", "e2e/teams.spec.js"],
    });

    const metrics = classifyChanges({
      eventName: "pull_request",
      changedFiles: ["lib/metricsReport.js", "app/settings/admin/metrics/page.js"],
      manifest,
    });
    expect(metrics).toMatchObject({
      mode: "selected",
      runJest: true,
      runIntegration: true,
      integrationSpecs: ["__tests__/integration/metrics-dynamodb.test.js"],
      runE2e: true,
      e2eSpecs: ["e2e/admin-metrics.spec.js"],
    });
  });

  it("runs the full suite when a shared dependency of core changes (Sr SDE review)", () => {
    for (const file of [
      "lib/userLookup.js",
      "lib/tokens.js",
      "lib/audit.js",
      "components/SessionTimeoutWarning.js",
      "components/ReauthDialog.js",
    ]) {
      const res = classifyChanges({
        eventName: "pull_request",
        changedFiles: [file],
        manifest,
      });
      expect({ file, mode: res.mode }).toEqual({ file, mode: "full" });
    }
  });

  it("maps DeletionDecisionsDialog to every area that imports it", () => {
    const res = classifyChanges({
      eventName: "pull_request",
      changedFiles: ["components/DeletionDecisionsDialog.js"],
      manifest,
    });
    expect(res.integrationSpecs).toEqual(
      expect.arrayContaining([
        "__tests__/integration/auth-dynamodb.test.js",
        "__tests__/integration/capacity-dynamodb.test.js",
        "__tests__/integration/orgs-dynamodb.test.js",
      ]),
    );
  });

  it("unions specs across multiple matched areas (e.g. docs + single feature)", () => {
    const res = classifyChanges({
      eventName: "pull_request",
      changedFiles: ["README.md", "lib/coinFlip.js", "lib/capacity/sprints.js"],
      manifest,
    });
    expect(res).toMatchObject({
      mode: "selected",
      runJest: true,
      runIntegration: true,
      integrationSpecs: [
        "__tests__/integration/access-dynamodb.test.js",
        "__tests__/integration/capacity-dynamodb.test.js",
        "__tests__/integration/coin-dynamodb.test.js",
      ],
      runE2e: true,
      e2eSpecs: ["e2e/capacity-planner.spec.js", "e2e/coin-flip.spec.js"],
    });
  });

  it("runs the full suite for shared/core changes", () => {
    for (const coreFile of [
      "proxy.js",
      "instrumentation.js",
      "app/layout.js",
      "app/globals.css",
      "lib/session.js",
      "lib/AuthContext.js",
      "lib/access/resolve.js",
      "lib/dynamodb.js",
      "lib/oauth.js",
      "lib/requestLog.js",
      "lib/traceContext.js",
      "lib/logSanitize.js",
      "components/Navigation.js",
    ]) {
      const res = classifyChanges({
        eventName: "pull_request",
        changedFiles: [coreFile],
        manifest,
      });
      expect({ file: coreFile, mode: res.mode, runJest: res.runJest, runIntegration: res.runIntegration, runE2e: res.runE2e, e2eSpecs: res.e2eSpecs }).toEqual({
        file: coreFile,
        mode: "full",
        runJest: true,
        runIntegration: true,
        runE2e: true,
        e2eSpecs: [],
      });
    }
  });

  it("runs the full suite for CI, workflow, config, and test-harness changes", () => {
    for (const ciFile of [
      ".github/workflows/test.yml",
      ".github/workflows/deploy.yml",
      "ci/test-map.json",
      "ci/select-tests.js",
      "package.json",
      "playwright.config.js",
      "jest.config.js",
      "e2e/fixtures.js",
      "e2e/global-setup.js",
      "e2e/routes.js",
      "scripts/init-db.mjs",
    ]) {
      const res = classifyChanges({
        eventName: "pull_request",
        changedFiles: [ciFile],
        manifest,
      });
      expect({ file: ciFile, mode: res.mode, runJest: res.runJest, runIntegration: res.runIntegration, runE2e: res.runE2e }).toEqual({
        file: ciFile,
        mode: "full",
        runJest: true,
        runIntegration: true,
        runE2e: true,
      });
    }
  });

  it("fails open to the full suite for any unmapped path", () => {
    const res = classifyChanges({
      eventName: "pull_request",
      changedFiles: ["README.md", "brand-new-dir/mystery.js"],
      manifest,
    });
    expect(res).toMatchObject({
      mode: "full",
      runJest: true,
      runIntegration: true,
      integrationSpecs: [],
      runE2e: true,
      e2eSpecs: [],
      unmappedFiles: ["brand-new-dir/mystery.js"],
    });
    expect(res.reason).toContain("unmapped:");
  });

  it("fails open to the full suite on classifier error or empty file list", () => {
    const errRes = classifyChanges({
      eventName: "pull_request",
      error: new Error("git diff failed"),
    });
    expect(errRes).toMatchObject({
      mode: "full",
      runJest: true,
      runIntegration: true,
      runE2e: true,
    });
    expect(errRes.reason).toContain("classifier-error:git diff failed");

    const emptyRes = classifyChanges({
      eventName: "pull_request",
      changedFiles: [],
      manifest,
    });
    expect(emptyRes).toMatchObject({
      mode: "full",
      reason: "no-changed-files",
      runJest: true,
      runIntegration: true,
      runE2e: true,
    });
  });

  it("forces the full suite when the ci:full label is present, even on docs-only PRs", () => {
    const res = classifyChanges({
      eventName: "pull_request",
      labels: ["documentation", "ci:full"],
      changedFiles: ["README.md"],
      manifest,
    });
    expect(res).toMatchObject({
      mode: "full",
      reason: "label:ci:full",
      runJest: true,
      runIntegration: true,
      integrationSpecs: [],
      runE2e: true,
      e2eSpecs: [],
    });
  });

  it("always runs the full suite for non-PR events (push to main, workflow_dispatch, schedule)", () => {
    for (const eventName of ["push", "workflow_dispatch", "schedule"]) {
      const res = classifyChanges({
        eventName,
        changedFiles: ["README.md"],
        manifest,
      });
      expect(res).toMatchObject({
        mode: "full",
        reason: `event:${eventName}`,
        runJest: true,
        runIntegration: true,
        integrationSpecs: [],
        runE2e: true,
        e2eSpecs: [],
      });
    }
  });
});

describe("ci/select-tests CLI and GitHub Actions outputs", () => {
  it("formats GitHub outputs and step summary cleanly", () => {
    const res = classifyChanges({
      eventName: "pull_request",
      changedFiles: ["lib/coinToss.js"],
      manifest: loadManifest(DEFAULT_MANIFEST_PATH),
    });
    const out = formatGithubOutputs(res);
    expect(out).toContain("mode=selected\n");
    expect(out).toContain("run_jest=true\n");
    expect(out).toContain("run_integration=true\n");
    expect(out).toContain("integration_specs=__tests__/integration/coin-dynamodb.test.js\n");
    expect(out).toContain("run_e2e=true\n");
    expect(out).toContain("e2e_specs=e2e/coin-flip.spec.js\n");

    const md = formatSummaryMarkdown(res);
    expect(md).toContain("### CI Test Selection");
    expect(md).toContain("`selected`");
    expect(md).toContain("`e2e/coin-flip.spec.js`");
  });

  it("fails open and writes full-suite outputs when manifest cannot be loaded", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-select-test-"));
    const outFile = path.join(tmpDir, "github-output.txt");
    const summaryFile = path.join(tmpDir, "github-summary.md");
    const origStdout = process.stdout.write;
    const origStderr = process.stderr.write;
    process.stdout.write = () => true;
    process.stderr.write = () => true;
    try {
      const res = runCli(
        {
          EVENT_NAME: "pull_request",
          PR_LABELS_JSON: "[]",
          GITHUB_OUTPUT: outFile,
          GITHUB_STEP_SUMMARY: summaryFile,
        },
        { manifestPath: path.join(tmpDir, "does-not-exist.json") }
      );
      expect(res.mode).toBe("full");
      expect(res.reason).toContain("classifier-error:");
      const written = fs.readFileSync(outFile, "utf8");
      expect(written).toContain("mode=full\n");
      expect(written).toContain("run_jest=true\n");
      expect(written).toContain("run_integration=true\n");
      expect(written).toContain("run_e2e=true\n");
      expect(fs.readFileSync(summaryFile, "utf8")).toContain("### CI Test Selection");
    } finally {
      process.stdout.write = origStdout;
      process.stderr.write = origStderr;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("honors ci:full label in runCli without needing git diff", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-select-label-"));
    const outFile = path.join(tmpDir, "github-output.txt");
    const origStdout = process.stdout.write;
    process.stdout.write = () => true;
    try {
      const res = runCli(
        {
          EVENT_NAME: "pull_request",
          PR_LABELS_JSON: JSON.stringify(["ci:full"]),
          GITHUB_OUTPUT: outFile,
        },
        { cwd: tmpDir }
      );
      expect(res.mode).toBe("full");
      expect(res.reason).toBe("label:ci:full");
      expect(fs.readFileSync(outFile, "utf8")).toContain("reason=label:ci:full\n");
    } finally {
      process.stdout.write = origStdout;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
