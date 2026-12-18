import { describe, it, expect } from "vitest";
import { execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const example = join(import.meta.dirname, "..", "examples", "agent");
const build = (adapter: string) =>
  execSync("npx vite build", { cwd: example, env: { ...process.env, PLINTH_ADAPTER: adapter }, stdio: "pipe" });

describe.skipIf(!existsSync(join(import.meta.dirname, "..", "dist", "vite", "index.js")))("vite plugin build", () => {
  it("builds the example for Node", () => {
    build("node");
    expect(existsSync(join(example, "dist/client/index.html"))).toBe(true);
    const server = readFileSync(join(example, "dist/server/index.mjs"), "utf8");
    expect(server).toContain("serve(");
  }, 120_000);

  it("builds the same example for Cloudflare with a generated wrangler.json", () => {
    build("cloudflare");
    const worker = readFileSync(join(example, "dist/worker/index.js"), "utf8");
    expect(worker).toContain("createWorker");
    expect(worker).not.toMatch(/from ["']node:sqlite["']/);
    const wrangler = JSON.parse(readFileSync(join(example, "dist/wrangler.json"), "utf8"));
    expect(wrangler.main).toBe("worker/index.js");
    expect(wrangler.d1_databases[0].binding).toBe("PLINTH_DB");
    expect(wrangler.queues.consumers[0].queue).toBe(wrangler.queues.producers[0].queue);
    expect(wrangler.triggers.crons).toEqual(["0 * * * *"]);
    expect(wrangler.durable_objects.bindings.map((b: any) => b.class_name)).toEqual(["PlinthRoom", "PlinthDaemon"]);
    expect(worker).toMatch(/export\s*\{[^}]*PlinthRoom/);
  }, 120_000);
});
