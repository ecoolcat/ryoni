import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdir, mkdtemp, realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { prowlOperations, type Operation } from "./prowl-catalog";
import { findProwlIndex, prowlIdentity, readProwlCounters, readProwlIndexDetails, type ProwlIdentity } from "./prowl-index";
import { engineHome } from "./paths";
import { OmpError } from "./harness/omp/client";
import { shellEnvironment } from "./harness/omp/environment";
import type { HostTool } from "./chat/host-tools";
import type { ProwlProject, ProwlReply, ProwlRequest, ProwlSnapshot } from "../../desktop/src/prowl-api";

const record = (value: unknown): Record<string, unknown> => value && !Array.isArray(value) && typeof value === "object" ? value as Record<string, unknown> : {};
const ansi = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const operations = new Map(prowlOperations.map(item => [item.id, item]));
const agentOperations = prowlOperations.filter(item => item.agent);
type Overview = { snapshot: ProwlSnapshot; indexes: Map<string, string> };
let overviewCache: { until: number; promise: Promise<Overview> } | undefined;
let availability: { until: number; promise: Promise<boolean> } | undefined;

async function standaloneFolder() {
  // This folder has no repo or registered project ancestor on a normal installation.
  return tmpdir();
}

function cli(args: string[], cwd: string, timeout: number, signal?: AbortSignal, stdin?: string, env = process.env) {
  return new Promise<string>((resolve, reject) => {
    const child = execFile("prowl", args, { cwd, timeout, signal, env: { ...env, NO_COLOR: "1" }, maxBuffer: 2 * 1024 * 1024 },
      (error, out, stderr) => {
        if (!error) { resolve(out.replace(ansi, "").trim()); return; }
        if ((error as NodeJS.ErrnoException).code === "ENOENT") { reject(new OmpError("Prowl is unavailable on this device.")); return; }
        if (signal?.aborted) { reject(new OmpError("Prowl operation cancelled.")); return; }
        if (error.killed) { reject(new OmpError("Prowl took too long to finish. Try again after its index is ready.")); return; }
        const lines = stderr.replace(ansi, "").split("\n").filter(Boolean);
        const detail = lines.find(line => /^(?:error|prowl):/i.test(line)) ?? lines.at(-1);
        reject(new OmpError(detail?.slice(0, 340) || "Prowl could not finish this operation."));
      });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(stdin);
  });
}

async function json(args: string[], cwd: string, timeout = 5000): Promise<unknown> {
  return JSON.parse(await cli(["--json", ...args], cwd, timeout));
}

export function prowlAvailable() {
  if (!availability || Date.now() >= availability.until) {
    const promise = Promise.all((process.env.PATH ?? "").split(":").filter(isAbsolute)
      .map(path => access(join(path, "prowl"), constants.X_OK).then(() => true, () => false))).then(found => found.some(Boolean));
    availability = { until: Date.now() + 5000, promise };
  }
  return availability.promise;
}

type RegisteredProject = { policy?: ProwlProject["policy"]; identity?: ProwlIdentity };

async function projectList(cwd: string) {
  const registry = await json(["status"], cwd).catch(() => undefined);
  const worktrees = new Map<string, RegisteredProject>();
  const registryReadable = registry === null || Array.isArray(registry);
  let partial = false, brainReadable = false;
  for (let offset = 0; offset < 500; offset += 100) {
    const start = record(await json(["brain", "projects", "--limit", "100", "--offset", String(offset), "--response-bytes", "1048576"], cwd).catch(() => undefined));
    if (!Array.isArray(start.projects)) { partial = !registryReadable || brainReadable; break; }
    brainReadable = true;
    for (const item of start.projects.map(record)) {
      if (typeof item.root !== "string" || !isAbsolute(item.root)) continue;
      const policy = record(item.policy);
      const identity = prowlIdentity(item.project_id, item.worktree_id);
      // Several registrations can share one root. A row that resolves to no
      // identity must not replace an entry that already carries one, or the
      // valid worktree is lost behind a stale duplicate.
      if (!identity && worktrees.get(item.root)?.identity) continue;
      worktrees.set(item.root, { identity,
        policy: { memory: policy.memory_enabled === true, sensitive: policy.sensitive === true,
          shared: policy.share_reusable === true, excluded: policy.excluded === true } });
    }
    if (!start.more) break;
    if (offset === 400) partial = true;
  }
  if (!Array.isArray(registry)) {
    if (!registryReadable && !brainReadable) throw new OmpError("Prowl could not read its registered projects.");
    return { worktrees, partial };
  }
  for (const entry of registry.map(record)) {
    if (typeof entry.root === "string" && isAbsolute(entry.root) && !worktrees.has(entry.root)) worktrees.set(entry.root, {});
  }
  return { worktrees, partial };
}

async function projectStats(path: string, { identity, policy }: RegisteredProject) {
  const available = (await stat(path).catch(() => undefined))?.isDirectory() === true;
  const index = await findProwlIndex(path, identity).catch(() => null);
  let stats;
  try { stats = index === null ? null : index ? readProwlCounters(index) : undefined; }
  catch { stats = null; }
  const project: ProwlProject = { path, name: basename(path) || path, available, indexed: !!stats?.lastIndex, policy,
    countersUnavailable: stats === null || (!stats && !available) || undefined,
    queries: 0, savedTokens: 0, answerTokens: 0, ...stats };
  return { project, index };
}

async function loadOverview(): Promise<Overview> {
  const indexes = new Map<string, string>();
  if (!await prowlAvailable()) return { snapshot: { projects: [] }, indexes };
  const cwd = await standaloneFolder();
  const version = (await cli(["--version"], cwd, 3500).catch(() => "")).match(/v?\d+\.\d+\.\d+(?:[\w.-]+)?/)?.[0];
  const { worktrees, partial } = await projectList(cwd);
  const known = new Map<string, RegisteredProject>();
  for (const [path, entry] of worktrees) {
    const canonical = await realpath(path).catch(() => path);
    if (!known.has(canonical) || entry.identity) known.set(canonical, entry);
  }
  const entries = [...known];
  const projects: ProwlProject[] = [];
  for (let offset = 0; offset < entries.length; offset += 8) {
    const page = await Promise.all(entries.slice(offset, offset + 8).map(([path, entry]) => projectStats(path, entry)));
    for (const { project, index } of page) {
      projects.push(project);
      if (index) indexes.set(project.path, index);
    }
  }
  return { snapshot: { version, projects: projects.sort((a, b) => b.savedTokens - a.savedTokens || a.name.localeCompare(b.name)),
    incomplete: partial || projects.some(project => project.countersUnavailable) || undefined }, indexes };
}

function getOverview(refresh: boolean) {
  if (!overviewCache || overviewCache.until < Date.now() || refresh) {
    const existing = overviewCache;
    if (existing?.until === Infinity) return existing.promise;
    const entry = { until: Infinity, promise: loadOverview() };
    overviewCache = entry;
    void entry.promise.then(() => { entry.until = Date.now() + 20000; },
      () => { if (overviewCache === entry) overviewCache = undefined; });
  }
  return overviewCache.promise;
}

async function directory(path: unknown) {
  if (typeof path !== "string" || path.length > 4096 || !isAbsolute(path)) throw new OmpError("Choose a project folder.");
  const cwd = await realpath(path).catch(() => "");
  if (!cwd || !(await stat(cwd).catch(() => undefined))?.isDirectory()) throw new OmpError("This project folder is unavailable.");
  return cwd;
}

function form(operation: Operation, values: unknown) {
  const input = record(values);
  return Object.fromEntries(operation.fields.map(field => {
    const value = input[field.key];
    if (field.kind === "check") return [field.key, value === true];
    if ((value === undefined || (typeof value === "string" && !value.trim())) && field.optional) return [field.key, ""];
    const limit = field.kind === "body" ? 32_768 : 4096;
    if (typeof value !== "string" || !value.trim() || value.length > limit || value.includes("\0")) {
      throw new OmpError(`Enter ${field.label.toLowerCase()}.`);
    }
    if (field.choices && !field.choices.some(choice => choice.value === value)) throw new OmpError(`Choose ${field.label.toLowerCase()}.`);
    return [field.key, value.trim()];
  }));
}

async function run(operation: Operation, project: unknown, values: unknown, signal?: AbortSignal, agent = false) {
  const cwd = operation.project ? await directory(project) : await standaloneFolder();
  const fields = form(operation, values);
  if (["attach", "explore", "brain-relocate"].includes(operation.id)) fields.query = await directory(fields.query);
  if (operation.id === "docs-add" && !fields.local) {
    let url: URL;
    try { url = new URL(String(fields.query)); } catch { throw new OmpError("Enter an HTTPS documentation URL."); }
    if (url.protocol !== "https:" || url.username || url.password) throw new OmpError("Enter an HTTPS documentation URL without credentials.");
  }
  if (operation.id === "docs-add" && fields.local) fields.query = await directory(fields.query);
  const command = operation.command(fields);
  let outputFolder: string | undefined;
  if (command.graph) {
    const parent = join(engineHome, "prowl-graphs");
    await mkdir(parent, { recursive: true, mode: 0o700 });
    outputFolder = await mkdtemp(join(parent, "graph-"));
    command.args.push("--html", join(outputFolder, "graph.html"));
  }
  if (!command.text) command.args.unshift(agent ? "--format=toon" : "--json");
  const env = agent ? { ...shellEnvironment(cwd), PROWL_BRAIN_HOME: process.env.PROWL_BRAIN_HOME } : process.env;
  const output = await cli(command.args, cwd, agent ? 25_000 : operation.long ? 240_000 : 14000, signal, command.stdin, env);
  if (!agent) overviewCache = undefined;
  const limit = agent ? 8192 : 110_000;
  return { output: output.slice(0, limit), directory: outputFolder, truncated: output.length > limit || undefined };
}

type Job = { controller: AbortController; result?: ProwlReply["prowlResult"]; error?: string; finished?: number };
const jobs = new Map<string, Job>();

export function stopProwlJobs() {
  for (const job of jobs.values()) if (!job.finished) job.controller.abort();
}

export async function handleProwl(request: ProwlRequest): Promise<ProwlReply> {
  if (request.op === "prowl-overview") return { prowlOverview: (await getOverview(request.refresh === true)).snapshot };
  if (request.op === "prowl-index-details") {
    const index = (await getOverview(false)).indexes.get(request.project);
    if (!index) return {};
    try { return { prowlIndexDetails: await readProwlIndexDetails(index) }; }
    catch { throw new OmpError("Could not read the Prowl index details."); }
  }
  if (request.op === "prowl-catalog") {
    const commands = await cli(["--help"], await standaloneFolder(), 4500).catch(() => "");
    return { prowlCatalog: { operations: prowlOperations.map(({ id, label, group, project, fields, confirm }) => ({ id, label, group, project, fields, confirm })), commands } };
  }
  if (request.op === "prowl-job") {
    const job = jobs.get(request.id);
    if (!job) throw new OmpError("This Prowl operation has expired.");
    if (request.cancel && !job.finished) job.controller.abort();
    return { prowlJob: { id: request.id, pending: !job.finished, error: job.error }, prowlResult: job.result };
  }
  const operation = operations.get(request.action);
  if (!operation) throw new OmpError("Choose a Prowl operation.");
  if (operation.confirm && request.confirmed !== true) throw new OmpError(operation.confirm);
  for (const [id, job] of jobs) if (job.finished && Date.now() - job.finished > 5 * 60_000) jobs.delete(id);
  if ([...jobs.values()].filter(job => !job.finished).length >= 4) throw new OmpError("Wait for another Prowl operation to finish.");
  const id = crypto.randomUUID(), controller = new AbortController();
  const job: Job = { controller };
  jobs.set(id, job);
  void run(operation, request.project, request.values, controller.signal).then(result => { job.result = result; },
    error => { job.error = error instanceof OmpError ? error.message : "Prowl could not finish this operation."; }).finally(() => { job.finished = Date.now(); });
  return { prowlJob: { id, pending: true } };
}

export function prowlTool(getCwd: () => string, enabled: () => boolean): HostTool {
  return {
    name: "ryoni_prowl", label: "Prowl code intelligence", loadMode: "essential",
    description: "Start here for questions about existing project code. Prowl returns small cited context, symbols, source spans, relationships, and indexed docs in this workspace. Use context for a question, then find, outline, references, or peek for exact evidence.",
    parameters: { type: "object", properties: {
      action: { type: "string", enum: agentOperations.map(item => item.id) },
      query: { type: "string", description: "Question, symbol, or project-relative path for the selected action", maxLength: 1000 },
    }, required: ["action"], additionalProperties: false },
    run: async (input, signal) => {
      if (!enabled()) throw new OmpError("Prowl is disabled in Ryoni settings.");
      const operation = typeof input.action === "string" ? operations.get(input.action) : undefined;
      if (!operation?.agent) throw new OmpError("Choose a read-only Prowl action.");
      const cwd = getCwd();
      if (cwd === homedir()) throw new OmpError("Open a project workspace to use Prowl.");
      const result = await run(operation, cwd, input, signal, true);
      return result.truncated ? result.output + "\n[Output shortened. Narrow the query.]" : result.output || "Prowl returned no results.";
    },
  };
}
