#!/usr/bin/env node
"use strict";

/**
 * Change-based CI test selector for pull requests.
 *
 * Pure Node.js with zero external dependencies so docs-only PRs do not need
 * `npm ci` before classifying. Every unexpected condition fails open to the
 * full test suite; non-PR events (`push`, `workflow_dispatch`, `schedule`)
 * always return the full suite without inspecting diffs.
 */

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const DEFAULT_MANIFEST_PATH = path.join(__dirname, "test-map.json");
const SAFE_SPEC_PATH = /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/;
const SAFE_SHA = /^[0-9a-f]{40}$/i;

/**
 * Normalize a repository-relative path to POSIX forward slashes with no leading `./`.
 */
function normalizePath(filePath) {
  return String(filePath || "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+/g, "/")
    .replace(/\/$/, "");
}

/**
 * Match a single path segment against a wildcard pattern supporting `*` and `?`.
 * Iterative DP avoids RegExp construction and ReDoS.
 */
function matchSegment(pattern, segment) {
  let p = 0;
  let s = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (s < segment.length) {
    if (p < pattern.length && (pattern[p] === "?" || pattern[p] === segment[s])) {
      p += 1;
      s += 1;
    } else if (p < pattern.length && pattern[p] === "*") {
      starIdx = p;
      matchIdx = s;
      p += 1;
    } else if (starIdx !== -1) {
      p = starIdx + 1;
      matchIdx += 1;
      s = matchIdx;
    } else {
      return false;
    }
  }

  while (p < pattern.length && pattern[p] === "*") {
    p += 1;
  }
  return p === pattern.length;
}

/**
 * Match a repo-relative POSIX path against a glob pattern (`**`, `*`, `?`).
 */
function matchGlob(pattern, filePath) {
  const pat = normalizePath(pattern);
  const file = normalizePath(filePath);
  if (!pat || !file) return false;

  const patSegs = pat.split("/");
  const fileSegs = file.split("/");
  const memo = new Map();

  function step(pi, fi) {
    const key = `${pi}:${fi}`;
    if (memo.has(key)) return memo.get(key);

    let result = false;
    if (pi === patSegs.length && fi === fileSegs.length) {
      result = true;
    } else if (pi < patSegs.length && patSegs[pi] === "**") {
      // `**` matches zero or more path segments.
      result = step(pi + 1, fi) || (fi < fileSegs.length && step(pi, fi + 1));
    } else if (pi < patSegs.length && fi < fileSegs.length) {
      result = matchSegment(patSegs[pi], fileSegs[fi]) && step(pi + 1, fi + 1);
    }

    memo.set(key, result);
    return result;
  }

  return step(0, 0);
}

function validateSpecList(list, label) {
  if (!Array.isArray(list)) {
    throw new Error(`Manifest ${label} must be an array`);
  }
  for (const item of list) {
    if (typeof item !== "string" || !SAFE_SPEC_PATH.test(item) || item.includes("..")) {
      throw new Error(`Invalid spec path in manifest ${label}: ${String(item)}`);
    }
  }
}

function loadManifest(manifestPath = DEFAULT_MANIFEST_PATH) {
  const raw = fs.readFileSync(manifestPath, "utf8");
  const manifest = JSON.parse(raw);

  if (!manifest || typeof manifest !== "object" || !manifest.areas || typeof manifest.areas !== "object") {
    throw new Error("Manifest missing top-level `areas` object");
  }
  if (typeof manifest.fullLabel !== "string" || !manifest.fullLabel.trim()) {
    throw new Error("Manifest missing `fullLabel`");
  }

  for (const [areaName, area] of Object.entries(manifest.areas)) {
    if (!area || typeof area !== "object") {
      throw new Error(`Area ${areaName} must be an object`);
    }
    if (!Array.isArray(area.patterns) || area.patterns.length === 0) {
      throw new Error(`Area ${areaName} must define a non-empty patterns array`);
    }
    if (area.full !== true) {
      if (typeof area.runJest !== "boolean") {
        throw new Error(`Area ${areaName} must define boolean runJest`);
      }
      validateSpecList(area.integration, `areas.${areaName}.integration`);
      validateSpecList(area.e2e, `areas.${areaName}.e2e`);
    }
  }

  return manifest;
}

function fullResult(reason, extra = {}) {
  return {
    mode: "full",
    reason,
    runJest: true,
    runIntegration: true,
    integrationSpecs: [],
    runE2e: true,
    e2eSpecs: [],
    matchedAreas: extra.matchedAreas || [],
    unmappedFiles: extra.unmappedFiles || [],
    changedFiles: extra.changedFiles || [],
  };
}

/**
 * Find all area names whose patterns match a given repo-relative path.
 */
function matchAreasForFile(filePath, manifest) {
  const normalized = normalizePath(filePath);
  const matched = [];
  for (const [areaName, area] of Object.entries(manifest.areas)) {
    if (area.patterns.some((pattern) => matchGlob(pattern, normalized))) {
      matched.push(areaName);
    }
  }
  return matched;
}

/**
 * Classify a run given its event, labels, changed files, and loaded manifest.
 * Never skips tests on non-pull_request events or on any error/unmapped input.
 */
function classifyChanges({
  eventName,
  labels = [],
  changedFiles,
  manifest,
  error = null,
}) {
  if (error) {
    return fullResult(`classifier-error:${error.message || String(error)}`);
  }

  if (eventName !== "pull_request") {
    return fullResult(`event:${eventName || "unknown"}`);
  }

  let loadedManifest = manifest;
  try {
    if (!loadedManifest) {
      loadedManifest = loadManifest();
    }
  } catch (err) {
    return fullResult(`classifier-error:${err.message}`);
  }

  const labelSet = new Set(Array.isArray(labels) ? labels.map((l) => String(l)) : []);
  if (labelSet.has(loadedManifest.fullLabel)) {
    return fullResult(`label:${loadedManifest.fullLabel}`);
  }

  if (!Array.isArray(changedFiles) || changedFiles.length === 0) {
    return fullResult("no-changed-files");
  }

  const files = [...new Set(changedFiles.map(normalizePath).filter(Boolean))].sort();
  if (files.length === 0) {
    return fullResult("no-changed-files");
  }

  const matchedAreas = new Set();
  const fullAreas = new Set();
  const unmappedFiles = [];

  for (const file of files) {
    const areas = matchAreasForFile(file, loadedManifest);
    if (areas.length === 0) {
      unmappedFiles.push(file);
      continue;
    }
    for (const areaName of areas) {
      matchedAreas.add(areaName);
      if (loadedManifest.areas[areaName].full === true) {
        fullAreas.add(areaName);
      }
    }
  }

  if (unmappedFiles.length > 0) {
    return fullResult(`unmapped:${unmappedFiles.slice(0, 3).join(",")}`, {
      matchedAreas: [...matchedAreas].sort(),
      unmappedFiles,
      changedFiles: files,
    });
  }

  if (fullAreas.size > 0) {
    return fullResult(`full-area:${[...fullAreas].sort().join(",")}`, {
      matchedAreas: [...matchedAreas].sort(),
      changedFiles: files,
    });
  }

  const areaList = [...matchedAreas].sort();
  let runJest = false;
  const integrationSpecs = new Set();
  const e2eSpecs = new Set();

  for (const areaName of areaList) {
    const area = loadedManifest.areas[areaName];
    if (area.runJest) runJest = true;
    for (const spec of area.integration) integrationSpecs.add(spec);
    for (const spec of area.e2e) e2eSpecs.add(spec);
  }

  const sortedIntegration = [...integrationSpecs].sort();
  const sortedE2e = [...e2eSpecs].sort();

  let mode = "selected";
  if (!runJest && sortedIntegration.length === 0 && sortedE2e.length === 0) {
    mode = "docs-only";
  } else if (
    areaList.includes("terraform") &&
    areaList.every((a) => a === "terraform" || a === "docs" || a === "jest-only")
  ) {
    mode = "terraform-only";
  }

  return {
    mode,
    reason: `areas:${areaList.join(",")}`,
    runJest,
    runIntegration: sortedIntegration.length > 0,
    integrationSpecs: sortedIntegration,
    runE2e: sortedE2e.length > 0,
    e2eSpecs: sortedE2e,
    matchedAreas: areaList,
    unmappedFiles: [],
    changedFiles: files,
  };
}

function git(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function hasCommit(sha, cwd) {
  if (!sha || !SAFE_SHA.test(sha)) return false;
  try {
    git(["cat-file", "-e", `${sha}^{commit}`], cwd);
    return true;
  } catch {
    return false;
  }
}

/**
 * Determine changed files for a pull request using local git history (`contents: read`).
 * Uses `--no-renames` so both old and new paths of renamed files are classified.
 */
function getPrChangedFiles({ baseSha, headSha, cwd = process.cwd() }) {
  let output = "";
  if (hasCommit(baseSha, cwd) && hasCommit(headSha, cwd)) {
    output = git(["-c", "core.quotepath=false", "diff", "--name-only", "--no-renames", `${baseSha}...${headSha}`], cwd);
  } else {
    // Fallback for GitHub's synthetic PR merge commit (HEAD^1 = base, HEAD^2 = PR head).
    git(["rev-parse", "--verify", "HEAD^2"], cwd);
    output = git(["-c", "core.quotepath=false", "diff", "--name-only", "--no-renames", "HEAD^1", "HEAD"], cwd);
  }
  return output ? output.split(/\r?\n/).map(normalizePath).filter(Boolean) : [];
}

function parseLabelsJson(raw) {
  if (!raw || !raw.trim()) return [];
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error("PR_LABELS_JSON must be a JSON array");
  }
  return parsed.map((item) => String(item));
}

function sanitizeOutputValue(value) {
  return String(value).replace(/[\r\n]+/g, " ").trim();
}

function formatGithubOutputs(result) {
  return [
    `mode=${sanitizeOutputValue(result.mode)}`,
    `reason=${sanitizeOutputValue(result.reason)}`,
    `run_jest=${result.runJest ? "true" : "false"}`,
    `run_integration=${result.runIntegration ? "true" : "false"}`,
    `integration_specs=${sanitizeOutputValue(result.integrationSpecs.join(" "))}`,
    `run_e2e=${result.runE2e ? "true" : "false"}`,
    `e2e_specs=${sanitizeOutputValue(result.e2eSpecs.join(" "))}`,
  ].join("\n") + "\n";
}

function formatSummaryMarkdown(result) {
  const lines = [
    "### CI Test Selection",
    "",
    "| Field | Value |",
    "|---|---|",
    `| Mode | \`${result.mode}\` |`,
    `| Reason | \`${result.reason}\` |`,
    `| Jest + coverage | ${result.runJest ? "run (full)" : "skip (docs-only)"} |`,
    `| Integration | ${result.runIntegration ? (result.integrationSpecs.length ? result.integrationSpecs.map((s) => `\`${s}\``).join(", ") : "run (all)") : "skip"} |`,
    `| Playwright e2e | ${result.runE2e ? (result.e2eSpecs.length ? result.e2eSpecs.map((s) => `\`${s}\``).join(", ") : "run (all)") : "skip"} |`,
  ];
  if (result.matchedAreas.length > 0) {
    lines.push(`| Matched areas | ${result.matchedAreas.map((a) => `\`${a}\``).join(", ")} |`);
  }
  if (result.unmappedFiles.length > 0) {
    lines.push(`| Unmapped files (fail-open) | ${result.unmappedFiles.slice(0, 10).map((f) => `\`${f}\``).join(", ")} |`);
  }
  lines.push("");
  return lines.join("\n");
}

function runCli(env = process.env, { manifestPath = DEFAULT_MANIFEST_PATH, cwd = process.cwd() } = {}) {
  let result;
  try {
    const eventName = env.EVENT_NAME || "";
    if (eventName !== "pull_request") {
      result = classifyChanges({ eventName });
    } else {
      const manifest = loadManifest(manifestPath);
      const labels = parseLabelsJson(env.PR_LABELS_JSON || "[]");
      if (labels.includes(manifest.fullLabel)) {
        result = classifyChanges({ eventName, labels, manifest });
      } else {
        const changedFiles = getPrChangedFiles({
          baseSha: env.PR_BASE_SHA || "",
          headSha: env.PR_HEAD_SHA || "",
          cwd,
        });
        result = classifyChanges({ eventName, labels, changedFiles, manifest });
      }
    }
  } catch (err) {
    result = classifyChanges({ eventName: env.EVENT_NAME || "pull_request", error: err });
    process.stderr.write(`::warning::CI test selector failed open to full suite: ${err.message}\n`);
  }

  const outputs = formatGithubOutputs(result);
  if (env.GITHUB_OUTPUT) {
    fs.appendFileSync(env.GITHUB_OUTPUT, outputs, "utf8");
  }
  if (env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, formatSummaryMarkdown(result), "utf8");
  }
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  return result;
}

if (require.main === module) {
  runCli();
}

module.exports = {
  DEFAULT_MANIFEST_PATH,
  normalizePath,
  matchGlob,
  loadManifest,
  matchAreasForFile,
  classifyChanges,
  getPrChangedFiles,
  parseLabelsJson,
  formatGithubOutputs,
  formatSummaryMarkdown,
  runCli,
};
