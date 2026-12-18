import { newQuickJSWASMModuleFromVariant, newVariant, shouldInterruptAfterDeadline } from "quickjs-emscripten-core";
import type { QuickJSWASMModule, QuickJSContext, QuickJSHandle, QuickJSSyncVariant } from "quickjs-emscripten-core";
import releaseSync from "@jitl/quickjs-wasmfile-release-sync";

const baseVariant = releaseSync as unknown as QuickJSSyncVariant;

/**
 * Sandbox: run untrusted JavaScript (for example code an agent wrote) in an isolated
 * QuickJS engine compiled to WebAssembly. No network, filesystem, timers or host
 * objects unless you pass them in as `input`, `files` or `tools`. Time and memory are
 * capped. The same engine runs on every adapter, Cloudflare Workers included.
 *
 *   const r = await sandbox.run("input.a + input.b", { input: { a: 1, b: 2 } });
 *   r.value // 3
 */

export interface SandboxOptions {
  /** JSON value exposed as the global `input`. */
  input?: unknown;
  /** Read-only text files exposed as the global `files` ({ path: contents }). */
  files?: Record<string, string>;
  /** Host functions exposed under the global `tools`. Arguments and results are JSON; they may be async. */
  tools?: Record<string, (...args: any[]) => unknown>;
  /** Wall-clock limit. Default 1000 ms. */
  timeoutMs?: number;
  /** Heap limit. Default 32 MB. */
  memoryMb?: number;
  /** Treat the code as an ES module body: top-level await allowed, result is the default export. */
  module?: boolean;
}

export interface SandboxLog {
  level: "log" | "info" | "warn" | "error" | "debug";
  message: string;
}

export interface SandboxResult<T = unknown> {
  ok: boolean;
  /** The completion value (script) or default export (module), as JSON. */
  value?: T;
  error?: { name: string; message: string; stack?: string };
  logs: SandboxLog[];
  durationMs: number;
}

type WasmSource = () => Promise<WebAssembly.Module | ArrayBuffer | Uint8Array>;

let wasmSource: WasmSource | null = null;
let compiled: Promise<WebAssembly.Module> | null = null;

/**
 * Set by adapters whose bundles ship the engine's .wasm file next to the server
 * code (Cloudflare passes a precompiled WebAssembly.Module).
 */
export function setSandboxWasm(source: WasmSource): void {
  wasmSource = source;
  compiled = null;
}

async function defaultWasm(): Promise<Uint8Array> {
  // Unbundled (dev server, tests): read the engine from node_modules.
  const { createRequire } = await import(/* @vite-ignore */ "node:module");
  const { readFile } = await import(/* @vite-ignore */ "node:fs/promises");
  const file = createRequire(import.meta.url).resolve("@jitl/quickjs-wasmfile-release-sync/wasm");
  return new Uint8Array(await readFile(file));
}

function wasmModule(): Promise<WebAssembly.Module> {
  compiled ??= (async () => {
    const wasm = await (wasmSource ?? defaultWasm)();
    return wasm instanceof WebAssembly.Module ? wasm : WebAssembly.compile(wasm as BufferSource);
  })().catch((err) => {
    compiled = null;
    throw err;
  });
  return compiled;
}

/** A fresh engine instance per run: its own linear memory, discarded afterwards. */
async function newEngine(): Promise<QuickJSWASMModule> {
  return newQuickJSWASMModuleFromVariant(newVariant(baseVariant, { wasmModule: await wasmModule() }) as QuickJSSyncVariant);
}

const fmt = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));

export class SandboxTimeoutError extends Error {}

async function run<T = unknown>(code: string, options: SandboxOptions = {}): Promise<SandboxResult<T>> {
  const started = Date.now();
  const timeoutMs = options.timeoutMs ?? 1000;
  const deadline = started + timeoutMs;
  const logs: SandboxLog[] = [];
  const QuickJS = await newEngine();
  const memoryLimit = (options.memoryMb ?? 32) * 1024 * 1024;
  const memory = QuickJS.getWasmMemory();
  const baseline = memory.buffer.byteLength;
  let outOfMemory = false;
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(memoryLimit);
  runtime.setMaxStackSize(1024 * 1024);
  const timeUp = shouldInterruptAfterDeadline(deadline);
  // QuickJS cannot measure allocation sizes under emscripten, so the heap limit is
  // enforced on the instance's linear memory growth as well.
  runtime.setInterruptHandler((rt) => {
    if (memory.buffer.byteLength - baseline > memoryLimit) outOfMemory = true;
    return outOfMemory || timeUp(rt);
  });
  const vm = runtime.newContext();
  const pending = new Set<Promise<void>>();

  const toHandle = (ctx: QuickJSContext, value: unknown): QuickJSHandle => {
    if (value === undefined) return ctx.undefined;
    const r = ctx.evalCode(`(${JSON.stringify(value)})`);
    return ctx.unwrapResult(r);
  };

  try {
    // console
    const consoleObj = vm.newObject();
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      const fn = vm.newFunction(level, (...args) => {
        if (logs.length < 1000) logs.push({ level, message: args.map((a) => fmt(vm.dump(a))).join(" ") });
      });
      vm.setProp(consoleObj, level, fn);
      fn.dispose();
    }
    vm.setProp(vm.global, "console", consoleObj);
    consoleObj.dispose();

    // input and files
    const inputHandle = toHandle(vm, options.input ?? null);
    vm.setProp(vm.global, "input", inputHandle);
    inputHandle.dispose();
    const filesHandle = toHandle(vm, options.files ?? {});
    vm.setProp(vm.global, "files", filesHandle);
    filesHandle.dispose();
    vm.unwrapResult(vm.evalCode("Object.freeze(files); Object.freeze(input);")).dispose();

    // tools: host functions returning promises
    const toolsObj = vm.newObject();
    for (const [name, impl] of Object.entries(options.tools ?? {})) {
      const fn = vm.newFunction(name, (...argHandles) => {
        const args = argHandles.map((h) => vm.dump(h));
        const deferred = vm.newPromise();
        const p = (async () => impl(...args))()
          .then(
            (value) => {
              if (!vm.alive) return;
              const h = toHandle(vm, value === undefined ? null : JSON.parse(JSON.stringify(value)));
              deferred.resolve(h);
              h.dispose();
            },
            (err) => {
              if (!vm.alive) return;
              const e = vm.newError({ name: "ToolError", message: (err as Error)?.message ?? String(err) });
              deferred.reject(e);
              e.dispose();
            },
          )
          .finally(() => {
            pending.delete(p);
            if (vm.alive) deferred.dispose();
          });
        pending.add(p);
        return deferred.handle;
      });
      vm.setProp(toolsObj, name, fn);
      fn.dispose();
    }
    vm.setProp(vm.global, "tools", toolsObj);
    toolsObj.dispose();

    const evaluated = options.module ? vm.evalCode(code, "sandbox.mjs", { type: "module" }) : vm.evalCode(code, "sandbox.js");
    if (evaluated.error) {
      const err = vm.dump(evaluated.error);
      evaluated.error.dispose();
      return { ok: false, error: normalizeError(err, Date.now() > deadline, outOfMemory), logs, durationMs: Date.now() - started };
    }
    let resultHandle = evaluated.value;
    if (options.module) {
      // evalCode with type module returns the module namespace (or a promise of it with top-level await).
      const ns = await settle(vm, runtime, resultHandle, pending, deadline);
      resultHandle.dispose();
      if (!ns.ok) return { ok: false, error: outOfMemory ? normalizeError(null, false, true) : ns.error, logs, durationMs: Date.now() - started };
      resultHandle = vm.getProp(ns.handle, "default");
      ns.handle.dispose();
    }
    const settled = await settle(vm, runtime, resultHandle, pending, deadline);
    resultHandle.dispose();
    if (!settled.ok) return { ok: false, error: outOfMemory ? normalizeError(null, false, true) : settled.error, logs, durationMs: Date.now() - started };
    const value = vm.dump(settled.handle) as T;
    settled.handle.dispose();
    return { ok: true, value: value === undefined ? undefined : (JSON.parse(JSON.stringify(value ?? null)) as T), logs, durationMs: Date.now() - started };
  } catch (err) {
    const timedOut = Date.now() > deadline;
    return { ok: false, error: normalizeError(err, timedOut, outOfMemory), logs, durationMs: Date.now() - started };
  } finally {
    vm.dispose();
    runtime.dispose();
  }
}

function normalizeError(err: unknown, timedOut: boolean, oom = false): NonNullable<SandboxResult["error"]> {
  const e = err as { name?: string; message?: string; stack?: string } | string;
  const message = typeof e === "string" ? e : (e?.message ?? String(err));
  if (oom || /out of memory/i.test(message)) return { name: "MemoryError", message: "Sandbox memory limit exceeded" };
  if (timedOut || /interrupted/i.test(message)) return { name: "TimeoutError", message: "Sandbox time limit exceeded" };
  if (typeof e === "string") return { name: "Error", message: e };
  return { name: e?.name ?? "Error", message, ...(e?.stack ? { stack: e.stack } : {}) };
}

/** Resolves a handle that may be a promise, running jobs and waiting for host tools. */
async function settle(
  vm: QuickJSContext,
  runtime: { executePendingJobs(): any },
  handle: QuickJSHandle,
  pending: Set<Promise<void>>,
  deadline: number,
): Promise<{ ok: true; handle: QuickJSHandle } | { ok: false; error: NonNullable<SandboxResult["error"]> }> {
  const state = vm.getPromiseState(handle);
  if (state.type === "fulfilled" && state.notAPromise) return { ok: true, handle: handle.dup() };
  for (;;) {
    const jobs = runtime.executePendingJobs();
    if (jobs.error) {
      const err = vm.dump(jobs.error);
      jobs.error.dispose();
      return { ok: false, error: normalizeError(err, Date.now() > deadline) };
    }
    const s = vm.getPromiseState(handle);
    if (s.type === "fulfilled") return { ok: true, handle: s.value };
    if (s.type === "rejected") {
      const err = vm.dump(s.error);
      s.error.dispose();
      return { ok: false, error: normalizeError(err, false) };
    }
    if (Date.now() > deadline) return { ok: false, error: { name: "TimeoutError", message: "Sandbox time limit exceeded" } };
    if (!pending.size) return { ok: false, error: { name: "Error", message: "Promise never settles (nothing left to wait for)" } };
    const remaining = deadline - Date.now();
    await Promise.race([Promise.race(pending), new Promise((r) => setTimeout(r, remaining))]);
  }
}

export const sandbox = { run };
