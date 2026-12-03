import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import ts from "typescript";
import { MAX_PROGRAMS_PER_RUN, TsAdapter, tsAdapter, TsPrograms } from "../src/adapters/ts.ts";
import { collectSparsity, type SparsityResult } from "../src/sparsity.ts";
import { scanSparsity, type ScanResult } from "../src/sparsity-scan.ts";
import { resolveWorkerArgs, runSparsityWorker } from "../src/sparsity-extension.ts";

const minimalTsconfig = JSON.stringify({
  compilerOptions: { noLib: true, types: [], target: "ES2022", module: "ESNext", moduleResolution: "Bundler" },
  include: ["./**/*.ts"],
});

async function withFixture(files: Record<string, string>, run: (cwd: string) => Promise<void>, gitInit = false): Promise<void> {
  const cwd = await mkdtemp(join(tmpdir(), "ts-programs-bounds-"));
  try {
    for (const [path, source] of Object.entries(files)) {
      await mkdir(dirname(join(cwd, path)), { recursive: true });
      await writeFile(join(cwd, path), source, "utf8");
    }
    if (gitInit) {
      execFileSync("git", ["init", "-q"], { cwd });
      execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "-qm", "init"], { cwd });
    }
    await run(cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

test("TsPrograms.prepare enforces MAX_PROGRAMS_PER_RUN and blocks later cap bypass", () => {
  const files: Record<string, string> = {};
  for (let i = 1; i <= 6; i += 1) {
    files[`p${i}/tsconfig.json`] = minimalTsconfig;
    files[`p${i}/index.ts`] = `export function fn${i}() { return ${i}; }\n`;
  }
  return withFixture(files, async (cwd) => {
    const programs = new TsPrograms(cwd);
    try {
      const roots = Array.from({ length: 6 }, (_, i) => join(cwd, `p${i + 1}/index.ts`));
      programs.prepare(roots);
      assert.equal(programs.summary().length, MAX_PROGRAMS_PER_RUN);
      assert.equal(programs.sourceFileFor(join(cwd, "p5/index.ts")), undefined);
      assert.equal(programs.sourceFileFor(join(cwd, "p6/index.ts")), undefined);
      assert.equal(programs.summary().length, MAX_PROGRAMS_PER_RUN);
      const skipped = programs.describe().filter((note) => note.includes("program cap (4) reached"));
      assert.equal(skipped.length, 2, programs.describe().join("\n"));
    } finally {
      programs.dispose();
    }
  });
});

test("TsPrograms enforces source-file and time budgets across prepare and lazy lookup", () => withFixture({
  "a/tsconfig.json": minimalTsconfig,
  "a/helper.ts": "export function helperA() { return 1; }\n",
  "a/index.ts": "import { helperA } from './helper';\nexport function runA() { return helperA(); }\n",
  "b/tsconfig.json": minimalTsconfig,
  "b/index.ts": "export function runB() { return 2; }\n",
  "c/tsconfig.json": minimalTsconfig,
  "c/index.ts": "export function runC() { return 3; }\n",
}, async (cwd) => {
  const byFiles = new TsPrograms(cwd, new Map(), { maxFiles: 2 });
  try {
    byFiles.prepare([join(cwd, "a/index.ts"), join(cwd, "b/index.ts")]);
    assert.equal(byFiles.summary().length, 1);
    assert.equal(byFiles.summary()[0]?.files, 2);
    assert.equal(byFiles.sourceFileFor(join(cwd, "c/index.ts")), undefined);
    assert.ok(byFiles.describe().some((note) => note.includes("b/tsconfig.json skipped (source-file budget (2/2) reached)")));
    assert.ok(byFiles.describe().some((note) => note.includes("c/tsconfig.json skipped (source-file budget (2/2) reached)")));
  } finally {
    byFiles.dispose();
  }

  const byTime = new TsPrograms(cwd, new Map(), { budgetMs: 0 });
  try {
    byTime.prepare([join(cwd, "a/index.ts")]);
    assert.equal(byTime.summary().length, 0);
    assert.ok(byTime.describe().some((note) => note.includes("preparation time budget (0 ms) reached")));
  } finally {
    byTime.dispose();
  }
}));

test("TsPrograms skips tsconfig directory crawling, omits JS/TS receiverType, and releases handles on dispose", () => withFixture({
  "tsconfig.json": minimalTsconfig,
  "target.ts": "class Store {\n  run() {\n    this.touch();\n  }\n  touch() {}\n}\n",
  "unused1.ts": "export const u1 = 1;\n",
  "unused2.ts": "export const u2 = 2;\n",
  "unused3.ts": "export const u3 = 3;\n",
}, async (cwd) => {
  const originalReadDirectory = ts.sys.readDirectory;
  let readDirectoryCalls = 0;
  ts.sys.readDirectory = (...args) => {
    readDirectoryCalls += 1;
    return originalReadDirectory(...args);
  };
  const programs = new TsPrograms(cwd);
  const adapter = new TsAdapter();
  try {
    const targetPath = join(cwd, "target.ts");
    programs.prepare([targetPath]);
    assert.equal(readDirectoryCalls, 0, "tsconfig parsing must not walk include directories");
    assert.equal(programs.summary()[0]?.files, 1);

    adapter.attach(programs, cwd);
    const source = await readFile(targetPath, "utf8");
    const facts = adapter.parse(targetPath, source)!;
    const runDef = facts.definitions.find((def) => def.symbol === "Store.run")!;
    const touchCall = adapter.calls(facts, runDef).find((site) => site.name === "touch");
    assert.equal(touchCall?.via, "checker");
    assert.equal(touchCall?.receiverType, undefined, "JS/TS calls must not format unused receiverType");

    programs.dispose();
    assert.equal(programs.sourceFileFor(targetPath), undefined);
    assert.equal(programs.summary().length, 1);
  } finally {
    adapter.detach();
    programs.dispose();
    ts.sys.readDirectory = originalReadDirectory;
  }
}));

test("collectSparsity and scanSparsity do not leak programs on tsAdapter or build programs for unchosen caller hits", () => withFixture({
  "package.json": '{"name":"mono"}\n',
  "app/tsconfig.json": minimalTsconfig,
  "app/service.ts": "export function uniqueBillingAction() { return helper(); }\nfunction helper() { return 1; }\n",
  "other/tsconfig.json": minimalTsconfig,
  "other/mention.ts": "export const label = 'uniqueBillingAction';\n",
}, async (cwd) => {
  const collected = await collectSparsity({
    cwd,
    target: "app/service.ts:1",
    root: ".",
    maxDepth: 2,
    vicinity: 10,
    maxNodes: 16,
    callers: true,
    budgetMs: 20_000,
  });
  assert.ok(collected.coverage.notes.some((note) => note.includes("app/tsconfig.json")));
  assert.ok(!collected.coverage.notes.some((note) => note.includes("other/tsconfig.json")), "comment/string reference hit must not spawn a TS program");

  const serviceSource = await readFile(join(cwd, "app/service.ts"), "utf8");
  const afterCollect = tsAdapter.parse(join(cwd, "app/service.ts"), serviceSource)!;
  const serviceDef = afterCollect.definitions.find((def) => def.symbol === "uniqueBillingAction")!;
  assert.equal(tsAdapter.calls(afterCollect, serviceDef).find((site) => site.name === "helper")?.via, undefined, "module singleton tsAdapter must not retain previous run's TsPrograms");

  const scanned = await scanSparsity({
    cwd,
    diff: "worktree",
    anchors: ["app/service.ts:1"],
    maxDepth: 2,
    vicinity: 10,
    maxNodes: 16,
    maxAnchors: 10,
    budgetMs: 20_000,
    outputDir: join(cwd, ".pack"),
    inlineBudgetBytes: 40 * 1024,
  });
  assert.ok(scanned.coverage.notes.some((note) => note.includes("app/tsconfig.json")));
  assert.ok(!scanned.coverage.notes.some((note) => note.includes("other/tsconfig.json")));
}, true));

test("scanSparsity prioritizes production tsconfigs ahead of test-only tsconfigs", () => {
  const files: Record<string, string> = {
    "package.json": '{"name":"mono"}\n',
    "a-tests/tsconfig.json": minimalTsconfig,
    "a-tests/sample.test.ts": "export function testEntry() { return 0; }\n",
  };
  for (let i = 1; i <= 4; i += 1) {
    files[`p${i}/tsconfig.json`] = minimalTsconfig;
    files[`p${i}/index.ts`] = `export function prod${i}() { return ${i}; }\n`;
  }
  return withFixture(files, async (cwd) => {
    const scanned = await scanSparsity({
      cwd,
      diff: "worktree",
      anchors: ["a-tests/sample.test.ts:1", "p1/index.ts:1", "p2/index.ts:1", "p3/index.ts:1", "p4/index.ts:1"],
      maxDepth: 1,
      vicinity: 10,
      maxNodes: 20,
      maxAnchors: 10,
      budgetMs: 20_000,
      outputDir: join(cwd, ".pack"),
      inlineBudgetBytes: 40 * 1024,
    });
    assert.ok(scanned.coverage.notes.some((note) => note.includes("a-tests/tsconfig.json skipped (program cap (4) reached)")), scanned.coverage.notes.join("\n"));
    for (let i = 1; i <= 4; i += 1) {
      assert.ok(scanned.coverage.notes.some((note) => note.includes(`p${i}/tsconfig.json:`)), `missing p${i}`);
    }
  }, true);
});

test("runSparsityWorker isolates execution, honors abort, and recovers once with disclosed fallback after worker OOM", () => withFixture({
  "package.json": '{"name":"worker-fixture"}\n',
  "tsconfig.json": minimalTsconfig,
  "helper.ts": "export function helper() { return 42; }\n",
  "cart.ts": "import { helper } from './helper';\nexport function total() { return helper(); }\n",
}, async (cwd) => {
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    runSparsityWorker({ kind: "collect", params: { target: "cart.ts:2" }, cwd, runtime: {} }, { signal: aborted.signal }),
    /aborted/,
  );

  const distWorker = resolve(import.meta.dirname, "../dist/sparsity-worker.js");
  const counterFile = join(cwd, "attempts.txt");
  const oomOnceScript = join(cwd, "oom-once-worker.mjs");
  await writeFile(oomOnceScript, [
    "import { appendFileSync } from 'node:fs';",
    `import { runWorkerRequest } from ${JSON.stringify(distWorker)};`,
    "process.once('message', async (request) => {",
    `  appendFileSync(${JSON.stringify(counterFile)}, '1\\n');`,
    "  if (!request.runtime?.tsProgramsDisabledReason) {",
    "    process.stderr.write('FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory\\n');",
    "    process.exit(134);",
    "  }",
    "  const { text, details } = await runWorkerRequest(request);",
    "  process.send({ ok: true, text, details }, () => process.disconnect?.());",
    "});",
  ].join("\n"));

  const outputDir = join(cwd, "pack");
  const recovered = await runSparsityWorker(
    { kind: "scan", params: { anchors: ["cart.ts:2"], max_depth: 2 }, cwd, outputDir, runtime: {} },
    { heapLimitMb: 256, workerArgs: [oomOnceScript] },
  );
  const attempts = (await readFile(counterFile, "utf8")).trim().split("\n");
  assert.equal(attempts.length, 2, "must retry exactly once after OOM");
  const scanDetails = recovered.details as unknown as ScanResult;
  assert.ok(scanDetails.anchors.some((anchor) => anchor.symbol === "total"));
  assert.ok(scanDetails.coverage.notes.some((note) => note.includes("exceeded its 256 MiB heap limit")), scanDetails.coverage.notes.join("\n"));
  assert.match(await readFile(scanDetails.packPath, "utf8"), /helper/);

  const alwaysOomScript = join(cwd, "always-oom-worker.mjs");
  const alwaysCounter = join(cwd, "always-attempts.txt");
  await writeFile(alwaysOomScript, [
    "import { appendFileSync } from 'node:fs';",
    "process.once('message', () => {",
    `  appendFileSync(${JSON.stringify(alwaysCounter)}, '1\\n');`,
    "  process.stderr.write('FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory\\n');",
    "  process.exit(134);",
    "});",
  ].join("\n"));
  await assert.rejects(
    runSparsityWorker(
      { kind: "collect", params: { target: "cart.ts:2" }, cwd, runtime: {} },
      { heapLimitMb: 256, workerArgs: [alwaysOomScript] },
    ),
    /JavaScript heap limit/,
  );
  assert.equal((await readFile(alwaysCounter, "utf8")).trim().split("\n").length, 2, "must not retry more than once");

  const collected = await runSparsityWorker({ kind: "collect", params: { target: "cart.ts:2", callers: false }, cwd, runtime: {} });
  const collectDetails = collected.details as unknown as SparsityResult;
  assert.equal(collectDetails.anchor.symbol, "total");
  assert.ok(collectDetails.edges.some((edge) => edge.name === "helper" && edge.resolution === "exact"));

  const stallScript = join(cwd, "stall-worker.mjs");
  await writeFile(stallScript, [
    "process.once('message', () => {",
    "  setTimeout(() => {}, 30_000);",
    "});",
  ].join("\n"));

  const midRunAbort = new AbortController();
  const pendingAbort = runSparsityWorker(
    { kind: "collect", params: { target: "cart.ts:2" }, cwd, runtime: {} },
    { signal: midRunAbort.signal, workerArgs: [stallScript] },
  );
  setTimeout(() => midRunAbort.abort(), 50);
  await assert.rejects(pendingAbort, /aborted/);

  await assert.rejects(
    runSparsityWorker(
      { kind: "collect", params: { target: "cart.ts:2" }, cwd, runtime: {} },
      { timeoutMs: 80, workerArgs: [stallScript] },
    ),
    /timed out after 80 ms/,
  );

  const inProcess = await runSparsityWorker(
    { kind: "collect", params: { target: "cart.ts:2", callers: false }, cwd, runtime: {} },
    { workerArgs: null },
  );
  const inProcessDetails = inProcess.details as unknown as SparsityResult;
  assert.ok(
    inProcessDetails.coverage.notes.some((note) => note.includes("ran in-process without isolated heap limits")),
    inProcessDetails.coverage.notes.join("\n"),
  );
}, true));

test("resolveWorkerArgs avoids stale dist artifacts when src is newer and returns undefined when unrunnable", () => withFixture({
  "dist/sparsity-worker.js": "// built\n",
  "src/sparsity-worker.ts": "// source\n",
  "src/adapters/ts.ts": "// adapter\n",
}, async (cwd) => {
  const distWorker = join(cwd, "dist/sparsity-worker.js");
  const srcWorker = join(cwd, "src/sparsity-worker.ts");
  const srcDir = join(cwd, "src");
  const fakeTsx = join(cwd, "tsx-loader.mjs");
  const older = new Date("2026-01-01T00:00:00Z");
  const newer = new Date("2026-01-02T00:00:00Z");

  await utimes(distWorker, newer, newer);
  await utimes(srcWorker, older, older);
  await utimes(join(srcDir, "adapters/ts.ts"), older, older);
  const freshArgs = resolveWorkerArgs(512, { distWorker, srcWorker, srcDir, resolveTsx: () => fakeTsx });
  assert.deepEqual(freshArgs, ["--max-old-space-size=512", distWorker]);

  await utimes(join(srcDir, "adapters/ts.ts"), newer, newer);
  await utimes(distWorker, older, older);
  const staleArgs = resolveWorkerArgs(512, { distWorker, srcWorker, srcDir, resolveTsx: () => fakeTsx });
  assert.equal(staleArgs?.[1], "--import");
  assert.equal(staleArgs?.[3], srcWorker);

  const noTsxArgs = resolveWorkerArgs(512, { distWorker: join(cwd, "missing.js"), srcWorker, srcDir, resolveTsx: () => undefined });
  assert.equal(noTsxArgs, undefined);
}));

test("prepare script builds a runnable dist worker using only declared runtime dependencies", () => withFixture({
  "package.json": '{"name":"prepare-fixture"}\n',
  "cart.ts": "export function total() { return helper(); }\nfunction helper() { return 1; }\n",
}, async (cwd) => {
  const pkgRoot = resolve(import.meta.dirname, "..");
  const isolated = await mkdtemp(join(tmpdir(), "agentic-prepare-"));
  try {
    for (const entry of ["src", "bin", "package.json", "tsconfig.json", "tsconfig.cli.json", "tsconfig.emit.json"]) {
      await cp(join(pkgRoot, entry), join(isolated, entry), { recursive: true });
    }
    const manifest = JSON.parse(await readFile(join(isolated, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
      scripts: { prepare: string };
    };
    for (const name of Object.keys(manifest.dependencies)) {
      const destination = join(isolated, "node_modules", name);
      await mkdir(dirname(destination), { recursive: true });
      await symlink(await realpath(join(pkgRoot, "node_modules", name)), destination, "dir");
    }
    const tscBin = join(isolated, "node_modules/typescript/bin/tsc");
    const prepareArgs = manifest.scripts.prepare.replace(/^tsc\s+/, "").split(/\s+/);
    execFileSync(process.execPath, [tscBin, ...prepareArgs], { cwd: isolated, encoding: "utf8" });

    const distWorker = join(isolated, "dist/sparsity-worker.js");
    const result = await runSparsityWorker(
      { kind: "collect", params: { target: "cart.ts:1", callers: false }, cwd, runtime: {} },
      { workerArgs: ["--max-old-space-size=512", distWorker] },
    );
    const details = result.details as unknown as SparsityResult;
    assert.equal(details.anchor.symbol, "total");
    assert.ok(details.edges.some((edge) => edge.name === "helper" && edge.resolution === "exact"));
  } finally {
    await rm(isolated, { recursive: true, force: true });
  }
}, true));
