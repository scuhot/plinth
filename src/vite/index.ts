import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, relative } from "node:path";
import type { Plugin, ResolvedConfig, ViteDevServer, InlineConfig } from "vite";
import type { ServerApp } from "../runtime/app.js";
import { createNodePlatform, startBackground, type NodePlatform } from "../adapters/node/platform.js";
import { toWebRequest, sendWebResponse } from "../adapters/node/http.js";

export type AdapterName = "node" | "cloudflare";

export interface CloudflareOptions {
  /** Worker name. Default: package name or "plinth-app". */
  name?: string;
  compatibilityDate?: string;
  /**
   * Resource IDs. Leave any of them out and `wrangler deploy` provisions the
   * resource automatically on first deploy.
   */
  d1DatabaseId?: string;
  d1DatabaseName?: string;
  kvNamespaceId?: string;
  r2BucketName?: string;
  queueName?: string;
  /** Plain-text vars written into wrangler.json (never put secrets here; use `wrangler secret put`). */
  vars?: Record<string, string>;
  /** Extra wrangler.json fields merged over the generated config. */
  wrangler?: Record<string, unknown>;
}

export interface PlinthOptions {
  /** Server entry that default-exports defineServer(...). Default "server/index.ts". */
  entry?: string;
  /** Deployment adapter for `vite build`. The PLINTH_ADAPTER env var overrides it. Default "node". */
  adapter?: AdapterName;
  /** Local state directory used by the dev server. Default ".plinth/dev". */
  devDataDir?: string;
  cloudflare?: CloudflareOptions;
}


function slug(name: string): string {
  return name.replace(/^@[^/]+\//, "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "plinth-app";
}

export function plinth(options: PlinthOptions = {}): Plugin {
  let config: ResolvedConfig;
  let entryPath: string;
  let adapter: AdapterName;
  let devPlatform: NodePlatform | null = null;
  let stopBackground: (() => Promise<void>) | null = null;

  return {
    name: "plinth",

    config(userConfig, env) {
      adapter = (process.env.PLINTH_ADAPTER as AdapterName | undefined) ?? options.adapter ?? "node";
      if (adapter !== "node" && adapter !== "cloudflare") {
        throw new Error(`[plinth] Unknown adapter "${adapter}". Use "node" or "cloudflare".`);
      }
      // Client assets go to dist/client so the server bundle can sit beside them.
      if (env.command === "build" && !userConfig.build?.ssr && !userConfig.build?.outDir) {
        return { build: { outDir: "dist/client" } };
      }
      return undefined;
    },

    configResolved(resolved) {
      config = resolved;
      entryPath = resolve(config.root, options.entry ?? "server/index.ts");
    },

    async configureServer(server: ViteDevServer) {
      if (!existsSync(entryPath)) {
        config.logger.warn(`[plinth] No server entry at ${relative(config.root, entryPath)}; server primitives are disabled.`);
        return;
      }
      const { loadEnv } = await import("vite");
      const env = { ...process.env, ...loadEnv(config.mode, config.envDir || config.root, "") };
      devPlatform = createNodePlatform({ dir: resolve(config.root, options.devDataDir ?? ".plinth/dev"), env });

      const loadApp = async (): Promise<ServerApp | null> => {
        const mod = await server.ssrLoadModule(entryPath);
        const app = mod.default as ServerApp | undefined;
        if (!app || typeof app.fetch !== "function") {
          throw new Error(`[plinth] ${relative(config.root, entryPath)} must default-export defineServer(...)`);
        }
        return app;
      };
      stopBackground = startBackground(devPlatform, async () => {
        try {
          return await loadApp();
        } catch {
          return null;
        }
      });
      // WebSocket upgrades for realtime rooms; everything else (Vite HMR) passes through.
      server.httpServer?.on("upgrade", (req, socket, head) => {
        if (req.headers["sec-websocket-protocol"] === "vite-hmr") return;
        devPlatform?.realtimeHub
          .handleUpgrade(req, socket, head, () => loadApp().catch(() => null), devPlatform)
          .catch(() => socket.destroy());
      });
      server.httpServer?.once("close", async () => {
        await stopBackground?.();
        devPlatform?.close();
        devPlatform = null;
      });

      // Runs before Vite's own middlewares, so server routes win over the SPA fallback.
      server.middlewares.use(async (req, res, next) => {
        const url = req.url ?? "/";
        if (url.startsWith("/@") || url.startsWith("/__vite") || url.startsWith("/node_modules/")) return next();
        try {
          const app = await loadApp();
          const response = await app!.fetch(toWebRequest(req), devPlatform!);
          if (!response) return next();
          await sendWebResponse(res, response);
        } catch (err) {
          server.ssrFixStacktrace(err as Error);
          next(err);
        }
      });
      config.logger.info(`  [plinth] server primitives active (${relative(config.root, entryPath)}), dev adapter: node`);
    },

    async closeBundle() {
      // Only react to the client build; the nested server build below sets build.ssr.
      if (config.command !== "build" || config.build.ssr) return;
      if (!existsSync(entryPath)) return;
      const { build } = await import("vite");
      const root = config.root;
      const distRoot = resolve(config.build.outDir, "..");
      const clientDir = resolve(config.build.outDir);
      const isCf = adapter === "cloudflare";
      const serverOutDir = join(distRoot, isCf ? "worker" : "server");

      const entryCode = isCf
        ? `import app from ${JSON.stringify(entryPath)};
import { createWorker } from "plinthjs/adapters/cloudflare";
const worker = createWorker(app);
export default worker.handlers;
export const PlinthRoom = worker.PlinthRoom;
export const PlinthDaemon = worker.PlinthDaemon;`
        : `import app from ${JSON.stringify(entryPath)};
import { serve } from "plinthjs/adapters/node";
import { fileURLToPath } from "node:url";
serve({ app, clientDir: fileURLToPath(new URL(${JSON.stringify(relative(serverOutDir, clientDir).split("\\").join("/") + "/")}, import.meta.url)) });`;

      // A real file (not a virtual module) keeps resolution identical to user code.
      const generatedEntry = join(root, ".plinth", "build", isCf ? "worker-entry.mjs" : "node-entry.mjs");
      mkdirSync(dirname(generatedEntry), { recursive: true });
      writeFileSync(generatedEntry, entryCode);

      const inline: InlineConfig = {
        root,
        configFile: false,
        logLevel: config.logLevel,
        mode: config.mode,
        resolve: isCf ? { conditions: ["workerd", "worker", "module", "browser", "import", "default"] } : undefined,
        ssr: isCf
          ? { target: "webworker", noExternal: true, resolve: { conditions: ["workerd", "worker", "module", "import", "default"] } }
          : { noExternal: true },
        build: {
          ssr: generatedEntry,
          outDir: serverOutDir,
          emptyOutDir: true,
          target: isCf ? "es2022" : "node22",
          minify: false,
          sourcemap: true,
          rollupOptions: {
            output: { entryFileNames: isCf ? "index.js" : "index.mjs", format: "es", inlineDynamicImports: true },
            external: isCf ? [/^cloudflare:/] : [/^node:/],
          },
        },
      };
      await build(inline);

      if (isCf) {
        const crons = await readSchedules(root, entryPath);
        writeWranglerConfig(distRoot, clientDir, serverOutDir, crons, options.cloudflare ?? {}, root);
        config.logger.info(`[plinth] Cloudflare Worker written to ${relative(root, serverOutDir)}; deploy with: npx wrangler deploy -c ${relative(root, join(distRoot, "wrangler.json"))}`);
      } else {
        config.logger.info(`[plinth] Node server written to ${relative(root, serverOutDir)}; start with: node ${relative(root, join(serverOutDir, "index.mjs"))}`);
      }
    },
  };
}

/** Loads the server entry in a throwaway Vite SSR runtime to read its cron schedules. */
async function readSchedules(root: string, entryPath: string): Promise<string[]> {
  const { createServer } = await import("vite");
  const server = await createServer({
    root,
    configFile: false,
    logLevel: "silent",
    appType: "custom",
    server: { middlewareMode: true, hmr: false, watch: null },
  });
  try {
    const mod = await server.ssrLoadModule(entryPath);
    const app = mod.default as ServerApp;
    return [...new Set(app.schedules.map((s) => s.def.cron.trim()))];
  } finally {
    await server.close();
  }
}

function writeWranglerConfig(
  distRoot: string,
  clientDir: string,
  workerDir: string,
  crons: string[],
  cf: CloudflareOptions,
  root: string,
): void {
  let pkgName = "plinth-app";
  try {
    pkgName = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).name ?? pkgName;
  } catch {
    /* no package.json */
  }
  const name = slug(cf.name ?? pkgName);
  const rel = (p: string) => relative(distRoot, p).split("\\").join("/");
  const queueName = cf.queueName ?? `${name}-jobs`;
  const wrangler: Record<string, unknown> = {
    $schema: "../node_modules/wrangler/config-schema.json",
    name,
    main: `${rel(workerDir)}/index.js`,
    compatibility_date: cf.compatibilityDate ?? "2026-12-01",
    compatibility_flags: ["nodejs_compat"],
    assets: {
      directory: rel(clientDir),
      binding: "ASSETS",
      not_found_handling: "single-page-application",
      run_worker_first: true,
    },
    observability: { enabled: true },
    d1_databases: [
      {
        binding: "PLINTH_DB",
        ...(cf.d1DatabaseName ? { database_name: cf.d1DatabaseName } : {}),
        ...(cf.d1DatabaseId ? { database_id: cf.d1DatabaseId } : {}),
      },
    ],
    kv_namespaces: [{ binding: "PLINTH_KV", ...(cf.kvNamespaceId ? { id: cf.kvNamespaceId } : {}) }],
    r2_buckets: [{ binding: "PLINTH_BLOB", ...(cf.r2BucketName ? { bucket_name: cf.r2BucketName } : {}) }],
    queues: {
      producers: [{ binding: "PLINTH_QUEUE", queue: queueName }],
      consumers: [{ queue: queueName, max_retries: 20, max_batch_size: 10 }],
    },
    // Realtime rooms and daemons. Always declared (unused objects cost nothing), with one
    // fixed migration tag so adding either feature later never needs a new migration.
    durable_objects: {
      bindings: [
        { name: "PLINTH_REALTIME", class_name: "PlinthRoom" },
        { name: "PLINTH_DAEMON", class_name: "PlinthDaemon" },
      ],
    },
    migrations: [{ tag: "plinth-v1", new_sqlite_classes: ["PlinthRoom", "PlinthDaemon"] }],
    ...(crons.length ? { triggers: { crons } } : {}),
    ...(cf.vars ? { vars: cf.vars } : {}),
    ...cf.wrangler,
  };
  mkdirSync(distRoot, { recursive: true });
  writeFileSync(join(distRoot, "wrangler.json"), JSON.stringify(wrangler, null, 2) + "\n");
}

export default plinth;
