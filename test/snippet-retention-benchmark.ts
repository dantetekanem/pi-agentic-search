import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
// Pass a baseline checkout after the sample count to run the same fixture against it.
const { runSearch }: typeof import("../src/search.ts") = process.argv[3]
  ? await import(pathToFileURL(resolve(process.argv[3], "src/search.ts")).href)
  : await import("../src/search.ts");

const cwd = await mkdtemp(join(tmpdir(), "snippet-retention-"));
const samples = Number(process.argv[2] ?? 20);
try {
  await mkdir(join(cwd, "sparse"));
  await mkdir(join(cwd, "dense"));
  for (let index = 0; index < 50; index++) {
    await writeFile(join(cwd, "sparse", `${index}.ts`), `needle(${index});\nother();\n`);
  }
  await writeFile(join(cwd, "dense", "target.ts"), `${"needle();\n".repeat(15000)}\nexport function needle() { return importantContext; }\n`);
  for (const path of ["sparse", "dense"]) {
    for (const context of [undefined, "important context"]) {
      const params = { query: "needle", path, context, intent: "definition" as const };
      const times: number[] = [];
      let digest: string | undefined;
      for (let index = -2; index < samples; index++) {
        const start = performance.now();
        const result = await runSearch(params, cwd);
        const elapsed = performance.now() - start;
        assert.equal(result.details.coverage.status, "complete");
        assert.equal(result.details.totalMatches, path === "dense" ? 15001 : 50);
        if (path === "dense") assert.equal(result.details.files[0]!.topMatch?.lineNumber, 15002);
        const current = createHash("sha256").update(JSON.stringify(result, (key, value) => {
          return key === "elapsedMs" || key === "durationMs" ? undefined : value;
        })).digest("hex");
        assert.equal(current, digest ?? current);
        digest = current;
        if (index >= 0) times.push(elapsed);
      }
      times.sort((a, b) => a - b);
      const percentile = (p: number) => Number(times[Math.ceil(times.length * p) - 1]!.toFixed(1));
      console.log(JSON.stringify({ path, context: Boolean(context), samples, digest, p50: percentile(.5), p95: percentile(.95) }));
    }
  }
} finally { await rm(cwd, { recursive: true, force: true }); }
