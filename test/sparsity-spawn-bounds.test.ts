import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { Collector, collectSparsity } from "../src/sparsity.ts";
import { gitCatFileBatch, scanSparsity } from "../src/sparsity-scan.ts";
import { rubyAdapter } from "../src/adapters/ruby.ts";

async function fixture(files: Record<string, string>, run: (cwd: string) => Promise<void>) {
  const cwd = await mkdtemp(join(tmpdir(), "sparsity-spawn-bounds-"));
  try {
    for (const [path, source] of Object.entries(files)) {
      await mkdir(dirname(join(cwd, path)), { recursive: true });
      await writeFile(join(cwd, path), source);
    }
    await run(cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

test("single-file searches match in memory without spawning rg", () => fixture({
  "package.json": '{"name":"fixture"}\n',
  "app/billing.rb": `RATE = 10

def total
  helper
  RATE
end

def helper
  1
end
`,
  "src/math.ts": "export function double(n: number) {\n  return n * 2;\n}\n",
  "src/app.ts": 'import { double } from "./math";\n\nexport function run(n: number) {\n  return double(n) + localHelper(n);\n}\n\nfunction localHelper(n: number) {\n  return n + 1;\n}\n',
}, async (cwd) => {
  assert.equal(await rubyAdapter.ready(), true);
  const rb = await collectSparsity({ cwd, target: "app/billing.rb:3", maxDepth: 1, maxNodes: 20, vicinity: 5, callers: false, budgetMs: 20_000 });
  assert.equal(rb.coverage.rgCalls, 0, "same-file Ruby method and constant lookups do not spawn rg");
  assert.ok(rb.nodes.some((node) => node.symbol === "helper" && node.startLine === 8));
  assert.ok(rb.nodes.some((node) => node.symbol === "RATE" && node.startLine === 1));

  const ts = await collectSparsity({ cwd, target: "src/app.ts:3", maxDepth: 1, maxNodes: 20, vicinity: 5, callers: false, budgetMs: 20_000, tsProgramsDisabledReason: "test" });
  assert.equal(ts.coverage.rgCalls, 0, "same-file and relative-import TS lookups do not spawn rg");
  assert.ok(ts.nodes.some((node) => node.symbol === "double" && node.path === "src/math.ts" && node.startLine === 1));
  assert.ok(ts.nodes.some((node) => node.symbol === "localHelper" && node.path === "src/app.ts" && node.startLine === 7));
}));

test("expand stops before resolving call sites at depth >= maxDepth while keeping frontier and effects", () => fixture({
  "package.json": '{"name":"fixture"}\n',
  "app/service.rb": `class Service
  def entry
    mid
  end

  def mid
    Rails.cache.delete("k")
    ExternalNamespace::Client.fetch
    unknown_helper
  end
end
`,
}, async (cwd) => {
  assert.equal(await rubyAdapter.ready(), true);
  const collector = new Collector({ cwd, maxDepth: 1, maxNodes: 20, vicinity: 5, budgetMs: 20_000 }, cwd, { rubyReady: true });
  const entry = await collector.node("app/service.rb", 2, 0);
  assert.ok(entry);
  const queue: Parameters<Collector["expand"]>[4] = [];
  await collector.expand(entry.node, entry.def, 0, [], queue);
  assert.equal(queue.length, 1);
  assert.equal(queue[0]!.depth, 1);

  const rgBefore = collector.budget.rgCalls;
  await collector.expand(queue[0]!.node, queue[0]!.def, queue[0]!.depth, queue[0]!.ancestry, queue);
  assert.equal(collector.budget.rgCalls, rgBefore, "expanding at depth === maxDepth spawns zero rg calls");
  assert.ok(collector.frontier.some((item) => item.includes("unknown_helper") && item.includes("depth 1")));
  assert.ok(queue[0]!.node.effects?.some((effect) => effect.kind === "cache" && effect.line === 7));
}));

test("negative namespaceUnderRoot misses and root file lists are cached across constants", () => fixture({
  "package.json": '{"name":"fixture"}\n',
  "app/a.rb": `class A
  def run
    MissingNs::First
    MissingNs::Second
  end
end
`,
  "app/b.rb": `class B
  def run
    MissingNs::Third
  end
end
`,
}, async (cwd) => {
  assert.equal(await rubyAdapter.ready(), true);
  const collector = new Collector({ cwd, maxDepth: 1, maxNodes: 20, vicinity: 5, budgetMs: 20_000 }, cwd, { rubyReady: true });
  const a = await collector.node("app/a.rb", 2, 0);
  assert.ok(a);
  await collector.expand(a.node, a.def, 0, [], []);
  const rgAfterA = collector.budget.rgCalls;

  const b = await collector.node("app/b.rb", 2, 0);
  assert.ok(b);
  await collector.expand(b.node, b.def, 0, [], []);
  assert.equal(collector.budget.rgCalls, rgAfterA, "second file referencing the same missing namespace reuses cached file list and negative namespace result");
  assert.equal(collector.edges.find((edge) => edge.from === b.node.id && edge.name === "MissingNs::Third")?.resolution, "external");
}));

test("scan with allCallers and allTests derives tests from callers without a redundant tests rg", () => fixture({
  "package.json": '{"name":"fixture"}\n',
  "lib/calc.rb": "class Calc\n  def compute_widget_score\n    1\n  end\nend\n",
  "lib/caller.rb": "class Runner\n  def go(calc)\n    calc.compute_widget_score\n  end\nend\n",
  "test/calc_test.rb": 'class CalcTest\n  def test_score\n    Calc.new.compute_widget_score\n  end\nend\n',
}, async (cwd) => {
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("add", ".");
  git("commit", "-qm", "base");
  await writeFile(join(cwd, "lib/calc.rb"), "class Calc\n  def compute_widget_score\n    2\n  end\nend\n");
  git("commit", "-qam", "change");

  const outputDir = join(cwd, "..", "out-all");
  const allResult = await scanSparsity({
    cwd,
    diff: "HEAD~1..HEAD",
    maxDepth: 1,
    vicinity: 5,
    maxNodes: 40,
    maxAnchors: 10,
    budgetMs: 20_000,
    outputDir,
    inlineBudgetBytes: 40 * 1024,
    allCallers: true,
    allTests: true,
  });
  const defaultResult = await scanSparsity({
    cwd,
    diff: "HEAD~1..HEAD",
    maxDepth: 1,
    vicinity: 5,
    maxNodes: 40,
    maxAnchors: 10,
    budgetMs: 20_000,
    outputDir: join(cwd, "..", "out-default"),
    inlineBudgetBytes: 40 * 1024,
  });

  try {
    const anchor = allResult.anchors.find((item) => item.symbol === "Calc#compute_widget_score");
    assert.ok(anchor);
    assert.equal(anchor.callers.length, 1);
    assert.equal(anchor.callers[0]!.path, "lib/caller.rb");
    assert.equal(anchor.tests.length, 1);
    assert.equal(anchor.tests[0]!.path, "test/calc_test.rb");
    assert.equal(allResult.testDefinitions?.length, 1);
    assert.equal(allResult.testDefinitions?.[0]!.path, "test/calc_test.rb");
    assert.ok(allResult.coverage.rgCalls < defaultResult.coverage.rgCalls, `expected fewer rg calls with deduped allCallers+allTests (${allResult.coverage.rgCalls} vs ${defaultResult.coverage.rgCalls})`);
  } finally {
    await rm(outputDir, { recursive: true, force: true });
    await rm(join(cwd, "..", "out-default"), { recursive: true, force: true });
  }
}));

test("gitCatFileBatch reads UTF-8, empty, and no-newline blobs while skipping missing and tree objects", () => fixture({
  "dir/utf8.txt": "café 🚀\nline 2\n",
  "dir/empty.txt": "",
  "dir/no-newline.txt": "tail without lf",
}, async (cwd) => {
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("add", ".");
  git("commit", "-qm", "init");

  const blobs = await gitCatFileBatch([
    "HEAD:dir/utf8.txt",
    "HEAD:dir/missing.txt",
    "HEAD:dir",
    "HEAD:dir/empty.txt",
    "HEAD:dir/no-newline.txt",
    "HEAD:dir/utf8.txt",
  ], cwd);

  assert.equal(blobs.size, 3);
  assert.equal(blobs.get("HEAD:dir/utf8.txt"), "café 🚀\nline 2\n");
  assert.equal(blobs.get("HEAD:dir/empty.txt"), "");
  assert.equal(blobs.get("HEAD:dir/no-newline.txt"), "tail without lf");
  assert.equal(blobs.has("HEAD:dir/missing.txt"), false);
  assert.equal(blobs.has("HEAD:dir"), false);
}));
