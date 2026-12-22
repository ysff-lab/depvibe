import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runCheck, shouldFail, formatReport } from "../src/index.js";

function mockFetch(t, body, status = 200) {
  const calls = [];
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    return { ok: status === 200, status, json: async () => body };
  };
  return calls;
}

const project = { pkg: "Example._-Pkg", pypi: true };
const mit = "License :: OSI Approved :: MIT License";

test("PyPI normalizes names and fetches only public metadata with a timeout", async (t) => {
  const info = {
    name: "Example_Pkg", version: "2.0", license_expression: "Apache-2.0",
    license: "MIT", classifiers: [mit], project_urls: { Source: "https://github.com/example/pkg" },
  };
  const calls = mockFetch(t, { info, urls: [{ url: "https://example.org/file" }] });
  const data = await runCheck(project);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://pypi.org/pypi/example-pkg/json");
  assert.equal(calls[0].options.headers, undefined);
  assert.ok(calls[0].options.signal instanceof AbortSignal);
  assert.equal(calls[0].options.redirect, "error");
  assert.equal(data.name, info.name);
  assert.equal(data.version, info.version);
  assert.equal(data.license.normalized, "Apache-2.0");
  assert.equal(data.health, null);
  assert.match(formatReport(data), /No health data/);
  assert.equal(shouldFail(data), false);
});

test("PyPI accepts specific aliases and a single known license classifier", async (t) => {
  const body = {};
  mockFetch(t, body);
  for (const [metadata, expected] of [
    [{ license: "MIT License" }, "MIT"],
    [{ license: "Apache License, Version 2.0" }, "Apache-2.0"],
    [{ classifiers: [mit, "Programming Language :: Python"] }, "MIT"],
    [{ license_expression: "GPL-3.0-only" }, "GPL-3.0-only"],
  ]) {
    body.info = { name: project.pkg, ...metadata };
    const data = await runCheck(project);
    assert.equal(data.license.normalized, expected);
    assert.equal(shouldFail(data), expected === "GPL-3.0-only");
  }
});

test("ambiguous or missing PyPI licenses require review, even with a permissive fallback", async (t) => {
  const body = {};
  mockFetch(t, body);
  for (const metadata of [
    {},
    { license_expression: "MIT OR GPL-3.0-only", license: "MIT" },
    { license_expression: "Custom", classifiers: [mit] },
    { license: "BSD" },
    { license: "Unlicensed" },
    { license: "MIT and custom terms", classifiers: [mit] },
    { classifiers: [mit, "License :: OSI Approved :: BSD License"] },
  ]) {
    body.info = { name: project.pkg, ...metadata };
    const data = await runCheck(project);
    assert.equal(data.license.verdict, "unknown");
    assert.equal(shouldFail(data), true);
  }
});

test("PyPI errors never fall back to npm and respect explicit license overrides", async (t) => {
  const calls = mockFetch(t, {}, 404);
  for (const [license, failure] of [[undefined, true], ["MIT", false], ["Custom", true], ["Unlicensed", true]]) {
    const data = await runCheck({ ...project, license });
    assert.match(data.errors[0], /PyPI: HTTP 404/);
    assert.equal(shouldFail(data), failure);
  }
  assert.equal(calls.length, 4);
  assert.ok(calls.every(({ url }) => url === "https://pypi.org/pypi/example-pkg/json"));
});

test("PyPI ignores malformed version and license metadata types", async (t) => {
  mockFetch(t, { info: { name: project.pkg, version: {}, license: {}, classifiers: {} } });
  const data = await runCheck(project);
  assert.equal(data.version, null);
  assert.equal(data.license.verdict, "unknown");
  assert.equal(data.errors.length, 0);
  assert.equal(shouldFail(data), true);
});

test("PyPI skips requests for invalid names and offline checks", async (t) => {
  const calls = mockFetch(t, {});
  for (const pkg of ["owner/repo", "name==1", ".pkg", "pkg-"]) {
    const data = await runCheck({ pkg, pypi: true });
    assert.match(data.errors[0], /Invalid PyPI project name/);
  }
  const offline = await runCheck({ ...project, network: false, license: "MIT", healthData: {
    lastCommitDate: new Date().toISOString(), issueResponseDays: 2,
  } });
  assert.equal(offline.health.overall, "healthy");
  assert.equal(offline.license.normalized, "MIT");
  assert.equal(calls.length, 0);
});

test("bare names still select npm by default", async (t) => {
  const calls = mockFetch(t, { name: "example", license: "MIT" });
  const data = await runCheck({ pkg: "example" });
  assert.equal(calls[0].url, "https://registry.npmjs.org/example");
  assert.equal(data.license.normalized, "MIT");
});

test("CLI selects PyPI explicitly and honors --offline, --json and --fail", () => {
  const cli = fileURLToPath(new URL("../bin/depvibe.js", import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [
    cli, "check", "--pypi", "--offline", "--json", "--fail", ...args,
  ], { encoding: "utf8" });
  assert.equal(run("owner/repo").status, 2);
  assert.equal(run("example").status, 1);
  const overridden = run("example", "--license", "MIT");
  assert.equal(overridden.status, 0);
  assert.equal(JSON.parse(overridden.stdout).health, null);
});
