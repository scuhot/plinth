/**
 * Which primitives each adapter can run. The Vite plugin checks the app against
 * this at build time, so an unsupported primitive fails the build with a clear
 * message instead of failing in production.
 */

export type AdapterName = "node" | "bun" | "cloudflare" | "vercel" | "aws";

export interface AppFeatures {
  crons: string[];
  realtime: boolean;
  daemons: string[];
}

const UNSUPPORTED: Record<AdapterName, Partial<Record<"realtime" | "daemon", string>>> = {
  node: {},
  bun: {},
  cloudflare: {},
  vercel: {
    realtime: "Vercel Functions cannot hold WebSocket connections. Deploy to node, bun or cloudflare, or remove `realtime`.",
    daemon: "Vercel has no long-lived processes. Use a `schedules` entry instead, or deploy to node, bun or cloudflare.",
  },
  aws: {
    realtime: "Lambda Function URLs cannot hold WebSocket connections. Deploy to node, bun or cloudflare, or remove `realtime`.",
    daemon: "Lambda has no long-lived processes. Use a `schedules` entry instead, or deploy to node, bun or cloudflare.",
  },
};

export function checkCapabilities(adapter: AdapterName, features: AppFeatures): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const u = UNSUPPORTED[adapter];
  if (features.realtime && u.realtime) errors.push(`realtime: ${u.realtime}`);
  if (features.daemons.length && u.daemon) errors.push(`daemons (${features.daemons.join(", ")}): ${u.daemon}`);
  if (adapter === "vercel") {
    const frequent = features.crons.filter((c) => {
      const [min, hour] = c.trim().split(/\s+/);
      return !/^\d+$/.test(min ?? "") || !/^\d+$/.test(hour ?? "");
    });
    if (frequent.length) {
      warnings.push(
        `schedules ${frequent.map((c) => `"${c}"`).join(", ")} run more than once a day; Vercel Hobby projects only allow daily cron jobs.`,
      );
    }
  }
  return { errors, warnings };
}
