import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, relative } from "node:path";
import { createRequire } from "node:module";
import type { Plugin, ResolvedConfig, ViteDevServer, InlineConfig } from "vite";
import type { ServerApp } from "../runtime/app.js";
import { createNodePlatform, startBackground, type NodePlatform } from "../adapters/node/platform.js";
import { toWebRequest, sendWebResponse } from "../adapters/node/http.js";

import { checkCapabilities, type AdapterName, type AppFeatures } from "../adapters/capabilities.js";
import { toEventBridgeCron } from "../adapters/aws/index.js";

export type { AdapterName } from "../adapters/capabilities.js";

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
  aws?: AwsOptions;
}

export interface AwsOptions {
  /** CloudFormation stack resource prefix / function name. Default: package name. */
  name?: string;
  memoryMb?: number;
  timeoutSeconds?: number;
  architecture?: "arm64" | "x86_64";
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
      if (!["node", "bun", "cloudflare", "vercel", "aws"].includes(adapter)) {
        throw new Error(`[plinth] Unknown adapter "${adapter}". Use node, bun, cloudflare, vercel or aws.`);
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
      const root = config.root;
      const distRoot = resolve(config.build.outDir, "..");
      const clientDir = resolve(config.build.outDir);

      // Load the app once to check it against the adapter and read its schedules.
      const features = await readAppFeatures(root, entryPath);
      const { errors, warnings } = checkCapabilities(adapter, features);
      for (const w of warnings) config.logger.warn(`[plinth] ${w}`);
      if (errors.length) {
        throw new Error(`[plinth] This app cannot be built for the "${adapter}" adapter:\n  - ${errors.join("\n  - ")}`);
      }

      const target = buildTarget(adapter, root, distRoot, clientDir, entryPath);
      await bundleServer(root, config, target);
      await target.finish(features, options);
      config.logger.info(`[plinth] ${target.done}`);
    },
  };
}

interface BuildTarget {
  outDir: string;
  fileName: string;
  entryCode: string;
  webworker: boolean;
  finish(features: AppFeatures, options: PlinthOptions): Promise<void> | void;
  done: string;
}

const rel = (from: string, to: string) => relative(from, to).split("\\").join("/");

export const SANDBOX_WASM_FILE = "plinth-quickjs.wasm";
const SANDBOX_WASM_ID = "plinth:quickjs-wasm";

/** Bundled servers load the sandbox engine from a .wasm file shipped beside them. */
const nodeWasmPrelude = `import { setSandboxWasm } from "plinthjs";
import { readFile as __plinthReadFile } from "node:fs/promises";
setSandboxWasm(() => __plinthReadFile(new URL("./${SANDBOX_WASM_FILE}", import.meta.url)));
`;
const workerWasmPrelude = `import { setSandboxWasm } from "plinthjs";
import __plinthQuickjsWasm from "${SANDBOX_WASM_ID}";
setSandboxWasm(async () => __plinthQuickjsWasm);
`;

function sandboxWasmPath(): string {
  return createRequire(import.meta.url).resolve("@jitl/quickjs-wasmfile-release-sync/wasm");
}

function buildTarget(adapter: AdapterName, root: string, distRoot: string, clientDir: string, entryPath: string): BuildTarget {
  const importApp = `import app from ${JSON.stringify(entryPath)};`;
  switch (adapter) {
    case "cloudflare": {
      const outDir = join(distRoot, "worker");
      return {
        outDir,
        fileName: "index.js",
        webworker: true,
        entryCode: `${workerWasmPrelude}${importApp}
import { createWorker } from "plinthjs/adapters/cloudflare";
const worker = createWorker(app);
export default worker.handlers;
export const PlinthRoom = worker.PlinthRoom;
export const PlinthDaemon = worker.PlinthDaemon;`,
        finish: (features, options) =>
          writeWranglerConfig(distRoot, clientDir, outDir, features.crons, options.cloudflare ?? {}, root),
        done: `Cloudflare Worker written to ${rel(root, outDir)}; deploy with: npx wrangler deploy -c ${rel(root, join(distRoot, "wrangler.json"))}`,
      };
    }
    case "vercel": {
      const output = join(root, ".vercel", "output");
      const fnDir = join(output, "functions", "__plinth.func");
      const indexHtml = existsSync(join(clientDir, "index.html")) ? readFileSync(join(clientDir, "index.html"), "utf8") : "";
      return {
        outDir: fnDir,
        fileName: "index.mjs",
        webworker: false,
        entryCode: `${nodeWasmPrelude}${importApp}
import { createVercelHandler } from "plinthjs/adapters/vercel";
export default createVercelHandler(app, { indexHtml: ${JSON.stringify(indexHtml)} });`,
        finish: (features) => writeVercelOutput(output, fnDir, clientDir, features.crons),
        done: `Vercel output written to ${rel(root, output)}; deploy with: npx vercel deploy --prebuilt`,
      };
    }
    case "aws": {
      const outDir = join(distRoot, "aws");
      return {
        outDir,
        fileName: "index.mjs",
        webworker: false,
        entryCode: `${nodeWasmPrelude}${importApp}
import { createLambdaHandler } from "plinthjs/adapters/aws";
import { fileURLToPath } from "node:url";
export const handler = createLambdaHandler(app, { clientDir: fileURLToPath(new URL("./client/", import.meta.url)) });`,
        finish: (features, options) => writeAwsOutput(outDir, clientDir, features.crons, options.aws ?? {}, root),
        done: `Lambda package written to ${rel(root, outDir)}; deploy with: cd ${rel(root, outDir)} && sam deploy --guided`,
      };
    }
    default: {
      const outDir = join(distRoot, "server");
      const runtime = adapter === "bun" ? "bun" : "node";
      return {
        outDir,
        fileName: "index.mjs",
        webworker: false,
        entryCode: `${nodeWasmPrelude}${importApp}
import { serve } from "plinthjs/adapters/node";
import { fileURLToPath } from "node:url";
serve({ app, clientDir: fileURLToPath(new URL(${JSON.stringify(rel(outDir, clientDir) + "/")}, import.meta.url)) });`,
        finish: () => {},
        done: `${runtime === "bun" ? "Bun" : "Node"} server written to ${rel(root, outDir)}; start with: ${runtime} ${rel(root, join(outDir, "index.mjs"))}`,
      };
    }
  }
}

async function bundleServer(root: string, config: ResolvedConfig, target: BuildTarget): Promise<void> {
  const { build } = await import("vite");
  // A real file (not a virtual module) keeps resolution identical to user code.
  const generatedEntry = join(root, ".plinth", "build", `entry-${target.fileName}`.replace(/\.js$/, ".mjs"));
  mkdirSync(dirname(generatedEntry), { recursive: true });
  writeFileSync(generatedEntry, target.entryCode);
  const ww = target.webworker;
  const inline: InlineConfig = {
    root,
    configFile: false,
    logLevel: config.logLevel,
    mode: config.mode,
    resolve: ww ? { conditions: ["workerd", "worker", "module", "browser", "import", "default"] } : undefined,
    ssr: ww
      ? { target: "webworker", noExternal: true, resolve: { conditions: ["workerd", "worker", "module", "import", "default"] } }
      : { noExternal: true },
    build: {
      ssr: generatedEntry,
      outDir: target.outDir,
      emptyOutDir: true,
      target: ww ? "es2022" : "node22",
      minify: false,
      sourcemap: true,
      rollupOptions: {
        output: {
          entryFileNames: target.fileName,
          format: "es",
          inlineDynamicImports: true,
          paths: { [SANDBOX_WASM_ID]: `./${SANDBOX_WASM_FILE}` },
        },
        external: ww ? [/^cloudflare:/, SANDBOX_WASM_ID, /^node:/] : [/^node:/, "bufferutil", "utf-8-validate"],
      },
    },
  };
  await build(inline);
  copyFileSync(sandboxWasmPath(), join(target.outDir, SANDBOX_WASM_FILE));
}

/** Loads the server entry in a throwaway Vite SSR runtime to read what it uses. */
async function readAppFeatures(root: string, entryPath: string): Promise<AppFeatures> {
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
    return {
      crons: [...new Set(app.schedules.map((s) => s.def.cron.trim()))],
      realtime: app.realtime !== null,
      daemons: app.daemons.map((d) => d.name),
      hostShell: !!app.definition.shell,
    };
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

function packageName(root: string): string {
  try {
    return JSON.parse(readFileSync(join(root, "package.json"), "utf8")).name ?? "plinth-app";
  } catch {
    return "plinth-app";
  }
}

function writeVercelOutput(output: string, fnDir: string, clientDir: string, crons: string[]): void {
  const staticDir = join(output, "static");
  rmSync(staticDir, { recursive: true, force: true });
  cpSync(clientDir, staticDir, { recursive: true });
  writeFileSync(join(fnDir, "package.json"), JSON.stringify({ type: "module" }) + "\n");
  writeFileSync(
    join(fnDir, ".vc-config.json"),
    JSON.stringify({ runtime: "nodejs22.x", handler: "index.mjs", launcherType: "Nodejs", shouldAddHelpers: false, supportsResponseStreaming: true }, null, 2) + "\n",
  );
  const config = {
    version: 3,
    routes: [
      { src: "^/assets/(.*)$", headers: { "cache-control": "public, max-age=31536000, immutable" }, continue: true },
      { handle: "filesystem" },
      { src: "^/.*$", dest: "/__plinth" },
    ],
    ...(crons.length
      ? { crons: crons.map((schedule) => ({ path: `/__plinth/cron?schedule=${encodeURIComponent(schedule)}`, schedule })) }
      : {}),
  };
  writeFileSync(join(output, "config.json"), JSON.stringify(config, null, 2) + "\n");
}

function writeAwsOutput(outDir: string, clientDir: string, crons: string[], aws: AwsOptions, root: string): void {
  cpSync(clientDir, join(outDir, "client"), { recursive: true });
  writeFileSync(join(outDir, "package.json"), JSON.stringify({ type: "module" }) + "\n");
  const name = slug(aws.name ?? packageName(root));
  const fn = name.replace(/(^|-)([a-z0-9])/g, (_m, _d, c: string) => c.toUpperCase()).replace(/[^A-Za-z0-9]/g, "") || "Plinth";
  const schedules = crons
    .map(
      (c, i) => `        Schedule${i + 1}:
          Type: ScheduleV2
          Properties:
            ScheduleExpression: "${toEventBridgeCron(c)}"
            ScheduleExpressionTimezone: UTC
            Input: '${JSON.stringify({ plinthCron: c })}'`,
    )
    .join("\n");
  const template = `# Generated by Plinth. Deploy with: sam deploy --guided
AWSTemplateFormatVersion: "2010-09-09"
Transform: AWS::Serverless-2016-10-31
Description: ${name} (Plinth app)

Parameters:
  LibsqlUrl:
    Type: String
    Description: libSQL / Turso database URL (libsql://...)
  LibsqlAuthToken:
    Type: String
    NoEcho: true
    Default: ""
    Description: libSQL / Turso auth token

Resources:
  ${fn}Bucket:
    Type: AWS::S3::Bucket
    Properties:
      PublicAccessBlockConfiguration:
        BlockPublicAcls: true
        BlockPublicPolicy: true
        IgnorePublicAcls: true
        RestrictPublicBuckets: true

  ${fn}Queue:
    Type: AWS::SQS::Queue
    Properties:
      VisibilityTimeout: ${Math.max(180, (aws.timeoutSeconds ?? 30) * 6)}
      MessageRetentionPeriod: 1209600

  ${fn}Function:
    Type: AWS::Serverless::Function
    Properties:
      CodeUri: .
      Handler: index.handler
      Runtime: nodejs22.x
      Architectures: [${aws.architecture ?? "arm64"}]
      MemorySize: ${aws.memoryMb ?? 512}
      Timeout: ${aws.timeoutSeconds ?? 30}
      FunctionUrlConfig:
        AuthType: NONE
      Environment:
        Variables:
          LIBSQL_URL: !Ref LibsqlUrl
          LIBSQL_AUTH_TOKEN: !Ref LibsqlAuthToken
          PLINTH_BUCKET: !Ref ${fn}Bucket
          PLINTH_QUEUE_URL: !Ref ${fn}Queue
      Policies:
        - S3CrudPolicy:
            BucketName: !Ref ${fn}Bucket
        - SQSSendMessagePolicy:
            QueueName: !GetAtt ${fn}Queue.QueueName
      Events:
        Jobs:
          Type: SQS
          Properties:
            Queue: !GetAtt ${fn}Queue.Arn
            BatchSize: 10
            FunctionResponseTypes: [ReportBatchItemFailures]
${schedules}

Outputs:
  Url:
    Description: Public URL of the app
    Value: !GetAtt ${fn}FunctionUrl.FunctionUrl
`;
  writeFileSync(join(outDir, "template.yaml"), template);
}
