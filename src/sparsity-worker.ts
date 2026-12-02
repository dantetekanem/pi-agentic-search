import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { collectContext, scanContext, type CollectInput, type ScanInput } from "./context.ts";
import { formatSparsity } from "./sparsity.ts";

export interface WorkerRuntime {
  indexCacheDir?: string;
  metricsLog?: string;
  tsProgramsDisabledReason?: string;
  extraNotes?: string[];
}

export type WorkerRequest =
  | { kind: "scan"; params: ScanInput; cwd: string; outputDir: string; runtime: WorkerRuntime }
  | { kind: "collect"; params: CollectInput; cwd: string; runtime: WorkerRuntime };

export type WorkerResponse =
  | { ok: true; text: string; details: Record<string, unknown> }
  | { ok: false; message: string };

export async function runWorkerRequest(request: WorkerRequest, signal?: AbortSignal): Promise<{ text: string; details: Record<string, unknown> }> {
  const runtime = { ...request.runtime, signal };
  if (request.kind === "scan") {
    const result = await scanContext(request.params, request.cwd, request.outputDir, runtime);
    const { inline, ...details } = result;
    return {
      text: inline,
      details: {
        ...details,
        nodes: undefined,
        edges: undefined,
        sections: details.sections.map((section) => ({ ...section, body: undefined })),
      },
    };
  }
  const result = await collectContext(request.params, request.cwd, runtime);
  return { text: formatSparsity(result), details: { ...result } };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isWorkerRequest(value: unknown): value is WorkerRequest {
  if (!isPlainObject(value)) return false;
  if (typeof value.cwd !== "string" || !isPlainObject(value.params) || !isPlainObject(value.runtime)) {
    return false;
  }
  if (value.kind === "scan") return typeof value.outputDir === "string";
  return value.kind === "collect";
}

function isMainEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

function sendAndExit(response: WorkerResponse, exitCode: number): void {
  const finish = () => {
    process.exitCode = exitCode;
    if (process.connected) process.disconnect();
  };
  if (typeof process.send === "function" && process.connected) {
    process.send(response, undefined, undefined, finish);
  } else {
    finish();
  }
}

if (isMainEntry() && typeof process.send === "function") {
  const controller = new AbortController();
  const stop = () => controller.abort(new Error("interrupted"));
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  process.once("disconnect", stop);
  process.once("message", async (message: unknown) => {
    try {
      if (!isWorkerRequest(message)) throw new Error("invalid sparsity worker request");
      const { text, details } = await runWorkerRequest(message, controller.signal);
      sendAndExit({ ok: true, text, details }, 0);
    } catch (error) {
      sendAndExit({ ok: false, message: error instanceof Error ? error.message : String(error) }, 1);
    } finally {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
      process.removeListener("disconnect", stop);
    }
  });
}
