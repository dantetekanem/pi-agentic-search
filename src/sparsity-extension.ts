import { spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, getAgentDir, truncateHead, type TruncationResult } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { summarizeMetrics } from "./metrics.ts";
import { clampInt } from "./shared.ts";
import { packId } from "./sparsity-scan.ts";
import { repositoryCwd } from "./context.ts";
import { runWorkerRequest, type WorkerRequest, type WorkerResponse } from "./sparsity-worker.ts";

interface ThemeLike {
  fg(color: string, text: string): string;
  bold(text: string): string;
}

export interface WorkerRunOptions {
  signal?: AbortSignal;
  heapLimitMb?: number;
  timeoutMs?: number;
  workerArgs?: string[] | null;
}

type WorkerOutcome =
  | { status: "ok"; value: { text: string; details: Record<string, unknown> } }
  | { status: "oom"; message: string }
  | { status: "error"; message: string };

const DEFAULT_WORKER_HEAP_MB = 3072;
const WORKER_STDERR_LIMIT = 16 * 1024;
const WORKER_KILL_GRACE_MS = 1_500;
const WORKER_MIN_TIMEOUT_MS = 90_000;
const WORKER_MAX_TIMEOUT_MS = 300_000;

const metricsLogPath = () => join(getAgentDir(), "sparsity", "metrics.jsonl");
const indexCacheDir = () => join(getAgentDir(), "sparsity", "index");

function workerEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (env.NODE_OPTIONS) {
    const cleaned = env.NODE_OPTIONS.replace(/(?:^|\s)--max[-_]old[-_]space[-_]size(?:=\S+|\s+\S+)?/g, "").trim();
    if (cleaned) env.NODE_OPTIONS = cleaned;
    else delete env.NODE_OPTIONS;
  }
  return env;
}

function defaultResolveTsx(): string | undefined {
  try {
    return createRequire(import.meta.url).resolve("tsx");
  } catch {
    return undefined;
  }
}

function newestSourceMtimeMs(dir: string): number {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) newest = Math.max(newest, newestSourceMtimeMs(full));
    else if (entry.name.endsWith(".ts")) newest = Math.max(newest, statSync(full).mtimeMs);
  }
  return newest;
}

export function resolveWorkerArgs(
  heapLimitMb: number,
  paths: { distWorker?: string; srcWorker?: string; srcDir?: string; resolveTsx?: () => string | undefined } = {},
): string[] | undefined {
  const heapFlag = `--max-old-space-size=${heapLimitMb}`;
  const distWorker = paths.distWorker ?? fileURLToPath(new URL("../dist/sparsity-worker.js", import.meta.url));
  const srcWorker = paths.srcWorker ?? fileURLToPath(new URL("./sparsity-worker.ts", import.meta.url));
  const srcDir = paths.srcDir ?? fileURLToPath(new URL(".", import.meta.url));
  const tsxPath = existsSync(srcWorker) ? (paths.resolveTsx ?? defaultResolveTsx)() : undefined;

  if (existsSync(distWorker)) {
    if (!tsxPath || !existsSync(srcDir)) return [heapFlag, distWorker];
    try {
      if (statSync(distWorker).mtimeMs >= newestSourceMtimeMs(srcDir)) return [heapFlag, distWorker];
    } catch {
      return [heapFlag, distWorker];
    }
    return [heapFlag, "--import", pathToFileURL(tsxPath).href, srcWorker];
  }
  return tsxPath ? [heapFlag, "--import", pathToFileURL(tsxPath).href, srcWorker] : undefined;
}

function isWorkerResponse(value: unknown): value is WorkerResponse {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (candidate.ok === true) {
    return typeof candidate.text === "string" && Boolean(candidate.details) && typeof candidate.details === "object" && !Array.isArray(candidate.details);
  }
  if (candidate.ok === false) return typeof candidate.message === "string";
  return false;
}

function isWorkerOom(code: number | null, exitSignal: NodeJS.Signals | null, stderr: string): boolean {
  return /JavaScript heap out of memory|Allocation failed -|ERR_WORKER_OUT_OF_MEMORY/i.test(stderr)
    || ((exitSignal === "SIGABRT" || code === 134) && /Mark-Compact|Ineffective mark-compacts|V8::FatalProcessOutOfMemory/i.test(stderr));
}

function classifyWorkerClose(
  state: { aborted: boolean; timedOut: boolean; response?: WorkerResponse },
  code: number | null,
  exitSignal: NodeJS.Signals | null,
  stderr: string,
  timeoutMs: number,
): WorkerOutcome {
  if (state.aborted) return { status: "error", message: "sparsity worker aborted" };
  if (state.timedOut) return { status: "error", message: `sparsity worker timed out after ${timeoutMs} ms` };
  if (state.response) {
    return state.response.ok
      ? { status: "ok", value: { text: state.response.text, details: state.response.details } }
      : { status: "error", message: state.response.message };
  }
  if (isWorkerOom(code, exitSignal, stderr)) {
    return { status: "oom", message: "sparsity worker exhausted its JavaScript heap limit" };
  }
  const tail = stderr.trim().split("\n").slice(-3).join(" | ");
  const reason = exitSignal ? `signal ${exitSignal}` : `exit code ${code ?? "unknown"}`;
  return { status: "error", message: `sparsity worker exited unexpectedly (${reason})${tail ? `: ${tail}` : ""}` };
}

function spawnWorkerOnce(request: WorkerRequest, args: string[], timeoutMs: number, signal?: AbortSignal): Promise<WorkerOutcome> {
  if (signal?.aborted) return Promise.resolve({ status: "error", message: "sparsity worker aborted" });
  return new Promise((resolveOutcome) => {
    const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe", "ipc"], env: workerEnv(), windowsHide: true });
    child.stdout?.resume();

    let stderr = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-WORKER_STDERR_LIMIT);
    });

    const state: { settled: boolean; aborted: boolean; timedOut: boolean; response?: WorkerResponse } = {
      settled: false,
      aborted: false,
      timedOut: false,
    };
    let killTimer: NodeJS.Timeout | undefined;

    const terminate = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGTERM");
      killTimer ??= setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, WORKER_KILL_GRACE_MS);
      killTimer.unref();
    };

    const timeout = setTimeout(() => {
      state.timedOut = true;
      terminate();
    }, timeoutMs);
    timeout.unref();

    const onAbort = () => {
      state.aborted = true;
      terminate();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const finish = (outcome: WorkerOutcome) => {
      if (state.settled) return;
      state.settled = true;
      clearTimeout(timeout);
      if (killTimer) clearTimeout(killTimer);
      signal?.removeEventListener("abort", onAbort);
      resolveOutcome(outcome);
    };

    child.once("message", (value: unknown) => {
      if (isWorkerResponse(value)) state.response = value;
    });
    child.once("error", (error) => {
      finish({ status: "error", message: `sparsity worker failed to start: ${error.message}` });
    });
    child.once("close", (code, exitSignal) => {
      finish(classifyWorkerClose(state, code, exitSignal, stderr, timeoutMs));
    });

    try {
      child.send(request, (error) => {
        if (error && !state.settled) terminate();
      });
    } catch (error) {
      terminate();
      finish({ status: "error", message: `sparsity worker failed to receive request: ${error instanceof Error ? error.message : String(error)}` });
    }
  });
}

export async function runSparsityWorker(request: WorkerRequest, options: WorkerRunOptions = {}): Promise<{ text: string; details: Record<string, unknown> }> {
  const heapLimitMb = options.heapLimitMb ?? DEFAULT_WORKER_HEAP_MB;
  const args = options.workerArgs === null ? undefined : options.workerArgs ?? resolveWorkerArgs(heapLimitMb);
  if (!args) {
    const inProcessRequest: WorkerRequest = {
      ...request,
      runtime: {
        ...request.runtime,
        extraNotes: [
          ...(request.runtime.extraNotes ?? []),
          "Sparsity worker unavailable; ran in-process without isolated heap limits.",
        ],
      },
    };
    return runWorkerRequest(inProcessRequest, options.signal);
  }
  const budgetMs = clampInt(request.params.budget_ms, request.kind === "scan" ? 30_000 : 20_000, 2_000, request.kind === "scan" ? 120_000 : 60_000);
  const timeoutMs = options.timeoutMs ?? Math.min(WORKER_MAX_TIMEOUT_MS, Math.max(WORKER_MIN_TIMEOUT_MS, budgetMs * 2 + 30_000));
  const first = await spawnWorkerOnce(request, args, timeoutMs, options.signal);
  if (first.status === "ok") return first.value;
  if (first.status === "oom" && !options.signal?.aborted && !request.runtime.tsProgramsDisabledReason) {
    const retryRequest: WorkerRequest = {
      ...request,
      runtime: {
        ...request.runtime,
        tsProgramsDisabledReason: `TypeScript compiler programs skipped after worker exceeded its ${heapLimitMb} MiB heap limit; syntax and import resolution used instead.`,
      },
    };
    const retry = await spawnWorkerOnce(retryRequest, args, timeoutMs, options.signal);
    if (retry.status === "ok") return retry.value;
    throw new Error(retry.message);
  }
  throw new Error(first.message);
}

export function renderSparsityCall(args: any, theme: ThemeLike): Text {
  if (args.target === undefined) {
    let scan = theme.fg("toolTitle", theme.bold("sparsity_scan "));
    scan += theme.fg("accent", Array.isArray(args.anchors) ? `${args.anchors.length} anchors` : String(args.diff ?? "worktree"));
    if (args.cwd) scan += theme.fg("dim", ` in ${String(args.cwd)}`);
    if (args.max_depth !== undefined) scan += theme.fg("dim", ` depth ${args.max_depth}`);
    if (args.output_dir) scan += theme.fg("dim", ` → ${String(args.output_dir)}`);
    return new Text(scan, 0, 0);
  }
  let text = theme.fg("toolTitle", theme.bold("sparsity_collect "));
  text += theme.fg("accent", String(args.target ?? ""));
  if (args.max_depth !== undefined) text += theme.fg("dim", ` depth ${args.max_depth}`);
  if (args.vicinity_check !== undefined) text += theme.fg("dim", ` vicinity ${args.vicinity_check}`);
  if (args.root) text += theme.fg("dim", ` root ${String(args.root)}`);
  if (args.callers === false) text += theme.fg("dim", " callers false");
  return new Text(text, 0, 0);
}

async function writeFullOutputIfTruncated(output: string, prefix: string, details: { truncation?: TruncationResult; fullOutputPath?: string }): Promise<string> {
  const truncation = truncateHead(output, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
  if (!truncation.truncated) return truncation.content;

  const tempDir = await mkdtemp(join(tmpdir(), prefix));
  const fullOutputPath = join(tempDir, "output.txt");
  await writeFile(fullOutputPath, output, "utf8");
  details.truncation = truncation;
  details.fullOutputPath = fullOutputPath;
  return `${truncation.content}\n\n[Output truncated. Full output saved to ${fullOutputPath}]`;
}

const SparsityParams = Type.Object({
  cwd: Type.Optional(Type.String({ description: "Repository checkout containing the target. Default: the session's working directory." })),
  target: Type.String({ description: "Anchor as path:line, where line is inside the Ruby/JS/TS method, scope, function or component to collect around. Example: app/models/billing/reader.rb:14" }),
  max_depth: Type.Optional(Type.Number({ description: "How many call hops to follow from the anchor. Default 3, max 4." })),
  vicinity_check: Type.Optional(Type.Number({ description: "Lines of context around each anchor line inside the definition, plus the same number of file lines above and below the definition (vicinity above/below). Default 20, max 60." })),
  max_nodes: Type.Optional(Type.Number({ description: "Hard cap on definitions returned. Default 24, max 60." })),
  root: Type.Optional(Type.String({ description: "Search root for resolution. Default: nearest component root above the target (component.yml, gemspec, package.json, Gemfile, .git), never above cwd." })),
  callers: Type.Optional(Type.Boolean({ description: "Also list static callers of the anchor within the root (depth 1, capped). Default true." })),
  budget_ms: Type.Optional(Type.Number({ description: "Traversal time budget in milliseconds after initial parser/index/program setup. Coverage wall time includes setup. Default 20000, max 60000." })),
});

const ScanParams = Type.Object({
  cwd: Type.Optional(Type.String({ description: "Repository checkout to scan. Default: the session's working directory. Use when the session is not inside the reviewed repository." })),
  diff: Type.Optional(Type.String({ description: "What changed: a git range like base..head or base...head, a single commit, or worktree (default) for uncommitted changes including untracked files." })),
  strict_revision: Type.Optional(Type.Boolean({ description: "Require a committed diff at checkout HEAD and a clean, full checkout without submodules. Reject before parsing or pack writes. Outputs must be outside the repository. Ignored files/dependencies are not verified. Default false; incompatible with worktree and anchors." })),
  anchors: Type.Optional(Type.Array(Type.String(), { description: "Instead of a diff, index these path:line anchors." })),
  max_depth: Type.Optional(Type.Number({ description: "Call hops to follow from each changed definition. Default 2, max 4." })),
  vicinity_check: Type.Optional(Type.Number({ description: "Lines of context around changed lines inside each changed definition, plus the same number of file lines above and below the definition and around every hunk of a file without a parser. Callers show three lines around the call site. Default 20, max 60." })),
  max_nodes: Type.Optional(Type.Number({ description: "Hard cap on callee definitions expanded across the whole pack; callers and tests have their own per-anchor caps. Default 120, max 300." })),
  max_anchors: Type.Optional(Type.Number({ description: "Hard cap on changed definitions expanded. Default 60, max 200. Production methods rank before tests and declarations." })),
  root: Type.Optional(Type.String({ description: "Narrow root override for every file. Omit it, or pass '.', to use the nearest component root per file (component.yml, gemspec, package.json, Gemfile, .git); a diff never collapses to the whole repository." })),
  budget_ms: Type.Optional(Type.Number({ description: "Total ripgrep/git time budget in milliseconds. Default 30000, max 120000." })),
  output_dir: Type.Optional(Type.String({ description: "Directory for pack.md and pack.json. Default: the Pi agent directory under sparsity/<id>. Give a review run's artifact directory to keep the pack with the run." })),
  inline_budget_kb: Type.Optional(Type.Number({ description: "How much of the pack to return inline before spilling sections to pack.md. Default 40 KB, max 48 KB." })),
});

export function registerSparsityTools(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "sparsity_scan",
    label: "Sparsity Scan",
    description: "Scan the code changes of a diff in one call. Finds every changed Ruby/JS/TS definition, expands what each one calls (to max_depth hops, resolved to definitions with exact/static_candidate/ambiguous/unresolved/external labels), lists static callers and tests for each, reports definitions removed by the diff that still have callers, and returns a ranked pack: manifest, changed definitions with their edges, direct callees, dangling symbols, recap of unresolved and untested paths, then depth-2 signatures. Changed files are read at the range head even when the checkout is elsewhere. Sections beyond the inline budget are written to pack.md with line ranges in the manifest. Run this once at the start of a review instead of exploring files by hand. Code Mode: await tools.sparsity_scan(args) returns a text string, not structured JSON.",
    promptSnippet: "At the start of a review, call sparsity_scan once with the diff (base..head or worktree) and, for a review run, output_dir set to the run's artifact directory. Read the manifest, then the anchor sections; read spilled sections from pack.md by line range only when a zone needs them. Unresolved edges and the frontier are coverage gaps to disclose, not evidence of absence.",
    promptGuidelines: [
      "Use sparsity_scan for the whole diff first; use sparsity_collect for one more anchor only when a reviewer needs deeper context on a specific definition.",
      "In Code Mode, call await tools.sparsity_scan(args) with the same arguments as a direct call. Read the returned text manifest and follow its pack paths and section line ranges; the result is not a JSON object.",
      "Anchors whose tests list is empty are untested by name; say so instead of assuming coverage.",
    ],
    parameters: ScanParams,

    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const cwd = await repositoryCwd(params.cwd, ctx.cwd);
      const diff = typeof params.diff === "string" ? params.diff : "worktree";
      const outputDir = typeof params.output_dir === "string" && params.output_dir.trim()
        ? params.output_dir.trim()
        : join(getAgentDir(), "sparsity", packId(cwd, diff, String(Date.now())));
      const result = await runSparsityWorker(
        { kind: "scan", params, cwd, outputDir, runtime: { indexCacheDir: indexCacheDir(), metricsLog: metricsLogPath() } },
        { signal },
      );
      const text = await writeFullOutputIfTruncated(result.text, "pi-sparsity-scan-", result.details as { truncation?: TruncationResult; fullOutputPath?: string });
      return { content: [{ type: "text", text }], details: result.details };
    },

    renderCall: renderSparsityCall,
  });

  pi.registerTool({
    name: "sparsity_collect",
    label: "Sparsity Collect",
    description: "Bounded call-context collection for one Ruby or JS/TS definition. Give it path:line inside a method, scope, function or component; it returns the enclosing definition with a fingerprint and ±N lines, the calls inside it resolved to definitions (exact, static candidate, ambiguous, unresolved or external) up to max_depth hops within the nearest component root, static callers of the anchor, cycles, the unexpanded frontier and coverage. Ruby resolution is by definition name and is a static candidate, not runtime proof. Use it instead of reading files by hand when tracing what a changed method touches. Code Mode: await tools.sparsity_collect(args) returns a text string, not structured JSON.",
    promptSnippet: "For a changed Ruby/JS/TS method or scope, call sparsity_collect with target path:line, max_depth 3 and vicinity_check 20 before reading neighbors by hand. Read the returned snippets and edges, not just the summary; follow unresolved or ambiguous edges with a direct read. Node IDs belong to that call; fingerprints let a later pass detect unchanged definitions.",
    promptGuidelines: [
      "Use sparsity_collect once per changed method or scope to gather its call context; use agentic_search to locate a definition when you only know a name.",
      "In Code Mode, call await tools.sparsity_collect(args) with the same arguments as a direct call and read the returned text, including snippets, edges and coverage; the result is not a JSON object.",
      "Treat Ruby edges as static candidates: a matching def name is not proof the call reaches it at runtime. Unresolved edges and the frontier are coverage gaps to disclose, not evidence of absence.",
    ],
    parameters: SparsityParams,

    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const cwd = await repositoryCwd(params.cwd, ctx.cwd);
      const result = await runSparsityWorker(
        { kind: "collect", params, cwd, runtime: { indexCacheDir: indexCacheDir(), metricsLog: metricsLogPath() } },
        { signal },
      );
      const text = await writeFullOutputIfTruncated(result.text, "pi-sparsity-collect-", result.details as { truncation?: TruncationResult; fullOutputPath?: string });
      return { content: [{ type: "text", text }], details: result.details };
    },

    renderCall: renderSparsityCall,
  });

  pi.registerCommand("agentic-search-stats", {
    description: "Summarize recent sparsity runs: timing, anchors, edges, unresolved rate, cache hits, tokens",
    handler: async (args, ctx) => {
      const last = clampInt(Number.parseInt(String(args ?? "").trim(), 10), 20, 1, 500);
      ctx.ui.notify(await summarizeMetrics(metricsLogPath(), last), "info");
    },
  });
}
