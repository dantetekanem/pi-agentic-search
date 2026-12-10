import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { normalizeRepoRelativePath } from "../shared.ts";
import { addRgExcludes, runGit } from "../sparsity-shared.ts";
import { rubyAdapter } from "./ruby.ts";
import { scriptFiles, scriptLanguage } from "../scripts.ts";
import type { AdapterDefinition, NamespaceInfo, ParamInfo } from "./types.ts";

export interface IndexedDefinition {
  symbol: string;
  name: string;
  kind: string;
  path: string;
  startLine: number;
  endLine: number;
  owner?: string;
  singleton?: boolean;
  params?: ParamInfo[];
  returns?: string;
  /** A method that is not public. */
  visibility?: "private" | "protected";
}

export interface IndexedNamespace {
  symbol: string;
  kind: "class" | "module";
  paths: string[];
  superclass?: string;
  mixins: string[];
}

export interface IndexedCallSite {
  path: string;
  line: number;
  receiver?: string;
  receiverType?: string;
  via?: string;
  inDef?: string;
  /** The call enqueues `receiver#name` (`Job.perform_later` is indexed under `perform`) instead of calling it. */
  enqueue?: true;
}

interface FileEntry {
  definitions: IndexedDefinition[];
  namespaces: Array<Omit<IndexedNamespace, "paths"> & { path: string }>;
  callSites: Array<IndexedCallSite & { name: string }>;
}

interface SerializedIndex {
  version: number;
  root: string;
  treeHash: string;
  strings: string[];
  files: Array<[number, Array<[number, number, number, number, number, number, number, ParamInfo[] | 0, number, number]>, Array<[number, number, number, number[]]>, Array<[number, number, number, number, number, number, number]>]>;
}

class Interner {
  readonly strings: string[] = [];
  private readonly ids = new Map<string, number>();

  id(value: string | undefined): number {
    if (value === undefined) return -1;
    const existing = this.ids.get(value);
    if (existing !== undefined) return existing;
    const id = this.strings.length;
    this.strings.push(value);
    this.ids.set(value, id);
    return id;
  }
}

function serialize(root: string, treeHash: string, files: Record<string, FileEntry>): Buffer {
  const strings = new Interner();
  const payload: SerializedIndex = { version: INDEX_VERSION, root, treeHash, strings: [], files: [] };
  for (const [path, entry] of Object.entries(files)) {
    payload.files.push([
      strings.id(path),
      entry.definitions.map((def) => [strings.id(def.symbol), strings.id(def.name), strings.id(def.kind), def.startLine, def.endLine, strings.id(def.owner), def.singleton ? 1 : 0, def.params ?? 0, strings.id(def.returns), strings.id(def.visibility)]),
      entry.namespaces.map((namespace) => [strings.id(namespace.symbol), namespace.kind === "class" ? 0 : 1, strings.id(namespace.superclass), namespace.mixins.map((mixin) => strings.id(mixin))]),
      entry.callSites.map((site) => [strings.id(site.name), site.line, strings.id(site.receiver), strings.id(site.receiverType), strings.id(site.via), strings.id(site.inDef), site.enqueue ? 1 : 0]),
    ]);
  }
  payload.strings = strings.strings;
  return gzipSync(Buffer.from(JSON.stringify(payload), "utf8"));
}

function deserialize(buffer: Buffer): { root: string; treeHash: string; version: number; files: Record<string, FileEntry> } {
  const payload = JSON.parse(gunzipSync(buffer).toString("utf8")) as SerializedIndex;
  const text = (id: number): string | undefined => (id < 0 ? undefined : payload.strings[id]);
  const files: Record<string, FileEntry> = {};
  for (const [pathId, defs, namespaces, sites] of payload.files) {
    const path = text(pathId)!;
    files[path] = {
      definitions: defs.map(([symbol, name, kind, startLine, endLine, owner, singleton, params, returns, visibility]) => ({
        symbol: text(symbol)!,
        name: text(name)!,
        kind: text(kind)!,
        path,
        startLine,
        endLine,
        owner: text(owner),
        singleton: singleton === 1 ? true : undefined,
        params: params === 0 ? undefined : params,
        returns: text(returns),
        ...(visibility >= 0 ? { visibility: text(visibility) as IndexedDefinition["visibility"] } : {}),
      })),
      namespaces: namespaces.map(([symbol, kind, superclass, mixins]) => ({
        symbol: text(symbol)!,
        kind: kind === 0 ? "class" : "module",
        path,
        superclass: text(superclass),
        mixins: mixins.map((mixin) => text(mixin)!),
      })),
      callSites: sites.map(([name, line, receiver, receiverType, via, inDef, enqueue]) => ({
        name: text(name)!,
        path,
        line,
        receiver: text(receiver),
        receiverType: text(receiverType),
        via: text(via),
        inDef: text(inDef),
        ...(enqueue === 1 ? { enqueue: true as const } : {}),
      })),
    };
  }
  return { root: payload.root, treeHash: payload.treeHash, version: payload.version, files };
}

export interface RubyIndex {
  root: string;
  treeHash: string;
  fileCount: number;
  definitions: IndexedDefinition[];
  bySymbol: Map<string, IndexedDefinition[]>;
  byName: Map<string, IndexedDefinition[]>;
  namespaces: Map<string, IndexedNamespace>;
  callSites: Map<string, IndexedCallSite[]>;
  builtMs: number;
  cacheHit: boolean;
  overlayFiles: number;
  skipped?: string;
}

export interface RubyIndexOptions {
  cwd: string;
  root: string;
  cacheDir: string;
  maxFiles?: number;
  signal?: AbortSignal;
  log?: (message: string) => void;
  overlay?: Map<string, string>;
}

// Earlier baselines may have been persisted after incomplete file discovery, with definitions from before a staged
// rename, or without the task blocks of rake files and the calls inside them.
const INDEX_VERSION = 12;
const DEFAULT_MAX_FILES = 25000;
// Match rg's Ruby type even when a deleted path is absent from discovery.
const RUBY_FILE_PATH = /(?:\.(?:rb|rake|gemspec|rbw)|(?:^|\/)(?:\.irbrc|Gemfile|Rakefile|config\.ru))$/;

function rgFiles(root: string, cwd: string, maxFiles: number, signal?: AbortSignal): Promise<{ files: string[]; capped: boolean }> {
  const args = ["--files", "--hidden", "--color=never", "-t", "ruby"];
  addRgExcludes(args);
  args.push(root);
  return new Promise((resolvePromise, reject) => {
    const files: string[] = [];
    let carry = "";
    let capped = false;
    let settled = false;
    const child = spawn("rg", args, { cwd, signal, stdio: ["ignore", "pipe", "ignore"] });
    const finish = () => {
      if (settled) return;
      settled = true;
      resolvePromise({ files, capped });
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      carry += chunk;
      const lines = carry.split("\n");
      carry = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        files.push(normalizeRepoRelativePath(line.trim()));
        if (files.length > maxFiles) {
          capped = true;
          child.kill();
          finish();
          return;
        }
      }
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (settled) return;
      const noMatches = code === 1 && files.length === 0 && !carry.trim();
      if (code !== 0 && !noMatches) {
        const reason = signal ? `terminated by ${signal}` : `exited with code ${code}`;
        reject(new Error(`Ruby file discovery failed: rg ${reason}`));
        return;
      }
      if (carry.trim()) files.push(normalizeRepoRelativePath(carry.trim()));
      capped = files.length > maxFiles;
      finish();
    });
  });
}

function fileEntry(path: string, source: string): FileEntry | undefined {
  const facts = rubyAdapter.parse(path, source);
  if (!facts) return undefined;
  const definitions: IndexedDefinition[] = facts.definitions.map((def: AdapterDefinition) => ({
    symbol: def.symbol,
    name: def.name,
    kind: def.kind,
    path,
    startLine: def.startLine,
    endLine: def.endLine,
    owner: def.owner,
    singleton: def.singleton,
    params: def.params?.some((param) => param.type) ? def.params : undefined,
    returns: def.returns,
    ...(def.visibility ? { visibility: def.visibility } : {}),
  }));
  const namespaces = facts.namespaces.map((namespace: NamespaceInfo) => ({
    symbol: namespace.symbol,
    kind: namespace.kind,
    path,
    superclass: namespace.superclass,
    mixins: namespace.mixins,
  }));
  const callSites: FileEntry["callSites"] = [];
  for (const def of facts.definitions) {
    if (def.kind === "class" || def.kind === "module" || def.kind === "constant") continue;
    const called = new Set<string>();
    for (const site of rubyAdapter.calls(facts, def)) {
      const enqueue = site.relationship === "enqueues";
      if (site.relationship !== "calls" && site.source !== "constant" && !enqueue) continue;
      // A mailer enqueue repeats the action call on its line; a job enqueue is the only site naming `perform`.
      if (enqueue && called.has(`${site.name}:${site.line}`)) continue;
      called.add(`${site.name}:${site.line}`);
      callSites.push({ name: site.name, path, line: site.line, receiver: site.receiver, receiverType: site.receiverType, via: site.via, inDef: def.symbol, ...(enqueue ? { enqueue: true as const } : {}) });
      // `new` runs the class's `initialize`, so it is a call site of that too, when the class is known: a constant
      // receiver, or a bare `new` inside the class's own methods.
      const built = site.receiverType ?? (site.receiver === undefined || site.receiver === "self" ? def.owner : undefined);
      if (site.name === "new" && !enqueue && built) callSites.push({ name: "initialize", path, line: site.line, receiver: site.receiver, receiverType: built, via: site.via, inDef: def.symbol });
    }
  }
  return { definitions, namespaces, callSites };
}

function assemble(root: string, treeHash: string, files: Record<string, FileEntry>, builtMs: number, cacheHit: boolean, overlayFiles: number): RubyIndex {
  const definitions: IndexedDefinition[] = [];
  const bySymbol = new Map<string, IndexedDefinition[]>();
  const byName = new Map<string, IndexedDefinition[]>();
  const namespaces = new Map<string, IndexedNamespace>();
  const callSites = new Map<string, IndexedCallSite[]>();
  for (const entry of Object.values(files)) {
    for (const def of entry.definitions) {
      definitions.push(def);
      bySymbol.set(def.symbol, [...(bySymbol.get(def.symbol) ?? []), def]);
      byName.set(def.name, [...(byName.get(def.name) ?? []), def]);
    }
    for (const namespace of entry.namespaces) {
      const existing = namespaces.get(namespace.symbol);
      if (existing) {
        if (!existing.paths.includes(namespace.path)) existing.paths.push(namespace.path);
        existing.superclass ??= namespace.superclass;
        for (const mixin of namespace.mixins) if (!existing.mixins.includes(mixin)) existing.mixins.push(mixin);
      } else {
        namespaces.set(namespace.symbol, { symbol: namespace.symbol, kind: namespace.kind, paths: [namespace.path], superclass: namespace.superclass, mixins: [...namespace.mixins] });
      }
    }
    for (const site of entry.callSites) {
      const { name, ...rest } = site;
      callSites.set(name, [...(callSites.get(name) ?? []), rest]);
    }
  }
  return { root, treeHash, fileCount: Object.keys(files).length, definitions, bySymbol, byName, namespaces, callSites, builtMs, cacheHit, overlayFiles };
}

/** An index of the given sources alone, for reading a few classes' ancestry without indexing their root. */
export function indexOfSources(sources: Map<string, string>): RubyIndex {
  const files: Record<string, FileEntry> = {};
  for (const [path, source] of sources) {
    const entry = fileEntry(path, source);
    if (entry) files[path] = entry;
  }
  return assemble(".", "sources", files, 0, false, 0);
}

async function treeHashFor(cwd: string, root: string, signal?: AbortSignal): Promise<string | undefined> {
  const spec = root === "." || root === "" ? "HEAD^{tree}" : `HEAD:${root}`;
  try {
    return (await runGit(["rev-parse", spec], cwd, signal)).trim();
  } catch {
    return undefined;
  }
}

async function dirtyFiles(cwd: string, root: string, signal?: AbortSignal, scripts: ReadonlySet<string> = new Set()): Promise<{ modified: string[]; deleted: string[]; untracked: string[] }> {
  const result = { modified: [] as string[], deleted: [] as string[], untracked: [] as string[] };
  const output = await runGit(["status", "--porcelain", "-z", "--untracked-files=all", "--", root === "" ? "." : root], cwd, signal);
  const entries = output.split("\0");
  const isRuby = (path: string) => RUBY_FILE_PATH.test(path) || scripts.has(path);
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (!entry) continue;
    const status = entry.slice(0, 2);
    const path = normalizeRepoRelativePath(entry.slice(3));
    // Porcelain -z gives the destination first, then a separate source pathname for renames/copies.
    if (/[RC]/.test(status)) {
      const original = normalizeRepoRelativePath(entries[++i]!);
      if (status.includes("R") && isRuby(original)) result.deleted.push(original);
    }
    if (!isRuby(path)) continue;
    if (status.includes("?")) result.untracked.push(path);
    else if (status.includes("D")) result.deleted.push(path);
    else result.modified.push(path);
  }
  return result;
}

function cacheKey(cwd: string, root: string, treeHash: string): string {
  return createHash("sha256").update(`${cwd}\n${root}\n${treeHash}\n${INDEX_VERSION}`).digest("hex").slice(0, 24);
}

export async function buildRubyIndex(options: RubyIndexOptions): Promise<RubyIndex> {
  const started = Date.now();
  const root = normalizeRepoRelativePath(options.root === "." ? "" : options.root) || ".";
  const log = options.log ?? (() => {});
  const ready = await rubyAdapter.ready();
  if (!ready) return { ...assemble(root, "none", {}, Date.now() - started, false, 0), skipped: "Prism parser unavailable" };

  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const discovery = await rgFiles(root, options.cwd, maxFiles, options.signal);
  if (discovery.capped) {
    return { ...assemble(root, "none", {}, Date.now() - started, false, 0), skipped: `more than ${maxFiles} Ruby files under ${root} exceed the index cap; discovery stopped at ${maxFiles + 1}` };
  }
  // Ruby scripts with no file ending, such as bin/production-errors, by their first line.
  const scripts = new Set([...(await scriptFiles(root, options.cwd, options.signal))].flatMap(([path, language]) => (language === "ruby" ? [path] : [])));
  const files = [...discovery.files, ...[...scripts].filter((path) => !discovery.files.includes(path))];

  const treeHash = (await treeHashFor(options.cwd, root, options.signal)) ?? "worktree";
  // A HEAD baseline needs verified status; without HEAD, read the worktree and never cache it.
  const dirty = treeHash === "worktree"
    ? { modified: [], deleted: [], untracked: [] }
    : await dirtyFiles(options.cwd, root, options.signal, scripts);
  const dirtySet = new Set([...dirty.modified, ...dirty.deleted, ...dirty.untracked]);
  const cachePath = join(options.cacheDir, `${cacheKey(options.cwd, root, treeHash)}.json.gz`);

  let base: Record<string, FileEntry> | undefined;
  let cacheHit = false;
  if (treeHash !== "worktree") {
    try {
      const parsed = deserialize(await readFile(cachePath));
      if (parsed.version === INDEX_VERSION && parsed.treeHash === treeHash && parsed.root === root) {
        base = parsed.files;
        cacheHit = true;
      }
    } catch {
      base = undefined;
    }
  }

  if (!base) {
    log(`Scanning code changes for agents… parsing ${files.length} Ruby files under ${root}`);
    base = {};
    const tracked = files.filter((path) => !dirty.untracked.includes(path));
    for (const path of tracked) {
      if (options.signal?.aborted) break;
      let source: string | undefined;
      if (dirtySet.has(path) && treeHash !== "worktree") {
        source = await runGit(["show", `HEAD:${path}`], options.cwd, options.signal).catch(() => undefined);
      } else {
        source = await readFile(resolve(options.cwd, path), "utf8").catch(() => undefined);
      }
      if (source === undefined) continue;
      const entry = fileEntry(path, source);
      if (entry) base[path] = entry;
    }
    for (const path of dirty.deleted) {
      const source = await runGit(["show", `HEAD:${path}`], options.cwd, options.signal).catch(() => undefined);
      if (source === undefined) continue;
      const entry = fileEntry(path, source);
      if (entry) base[path] = entry;
    }
    if (treeHash !== "worktree" && !options.signal?.aborted) {
      await mkdir(options.cacheDir, { recursive: true, mode: 0o700 });
      const temp = `${cachePath}.${process.pid}.tmp`;
      await writeFile(temp, serialize(root, treeHash, base), { mode: 0o600, flag: "wx" });
      await rename(temp, cachePath);
    }
  }

  const merged: Record<string, FileEntry> = { ...base };
  let overlayFiles = 0;
  for (const path of dirty.deleted) {
    if (merged[path]) {
      delete merged[path];
      overlayFiles += 1;
    }
  }
  for (const path of [...dirty.modified, ...dirty.untracked]) {
    const source = await readFile(resolve(options.cwd, path), "utf8").catch(() => undefined);
    if (source === undefined) continue;
    const entry = fileEntry(path, source);
    if (entry) {
      merged[path] = entry;
      overlayFiles += 1;
    }
  }
  for (const [path, source] of options.overlay ?? []) {
    const ruby = /\.(?:rb|rake)$/.test(path) || scriptLanguage(path, source.split("\n")[0]) === "ruby";
    if (!(root === "." || path === root || path.startsWith(`${root}/`)) || !ruby) continue;
    const entry = fileEntry(path, source);
    if (entry) {
      merged[path] = entry;
      overlayFiles += 1;
    }
  }

  return assemble(root, treeHash, merged, Date.now() - started, cacheHit, overlayFiles);
}

export function ancestorsOf(index: RubyIndex, symbol: string, limit = 12): string[] {
  const seen: string[] = [];
  const queue = [symbol];
  while (queue.length && seen.length < limit) {
    const current = queue.shift()!;
    if (seen.includes(current)) continue;
    seen.push(current);
    const namespace = index.namespaces.get(current);
    if (!namespace) continue;
    for (const mixin of namespace.mixins) queue.push(resolveConstant(index, mixin, current) ?? mixin);
    if (namespace.superclass) queue.push(resolveConstant(index, namespace.superclass, current) ?? namespace.superclass);
  }
  return seen;
}

/** The definitions `name` dispatches to on `typeSymbol` (`singleton` for a class method), searching its ancestors in order. */
export function lookupMethod(index: RubyIndex, typeSymbol: string, name: string, singleton: boolean): IndexedDefinition[] {
  for (const ancestor of ancestorsOf(index, typeSymbol)) {
    const direct = index.bySymbol.get(`${ancestor}${singleton ? "." : "#"}${name}`) ?? [];
    if (direct.length) return direct;
    if (singleton) {
      const instanceOnModule = index.bySymbol.get(`${ancestor}#${name}`) ?? [];
      if (instanceOnModule.length && index.namespaces.get(ancestor)?.kind === "module") return instanceOnModule;
    }
    const declared = (index.byName.get(name) ?? []).filter((item) => item.owner === ancestor && !["method", "singleton_method", "class", "module", "test"].includes(item.kind));
    if (declared.length) return declared;
  }
  return [];
}

export function resolveConstant(index: RubyIndex, reference: string, fromSymbol: string | undefined): string | undefined {
  const clean = reference.replace(/^::/, "");
  if (reference.startsWith("::")) return index.namespaces.has(clean) || index.bySymbol.has(clean) ? clean : undefined;
  const scopes = fromSymbol ? fromSymbol.split(/[#. ]/)[0]!.split("::") : [];
  for (let depth = scopes.length; depth >= 0; depth -= 1) {
    const candidate = [...scopes.slice(0, depth), clean].join("::");
    if (index.namespaces.has(candidate) || index.bySymbol.has(candidate)) return candidate;
  }
  return undefined;
}

export function displayRoot(cwd: string, root: string): string {
  const absolute = isAbsolute(root) ? root : resolve(cwd, root);
  const rel = relative(cwd, absolute);
  return rel === "" ? "." : normalizeRepoRelativePath(rel);
}
