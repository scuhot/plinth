import { defineConfig } from "vite";
import { plinth } from "plinthjs/vite";

export default defineConfig({
  plugins: [
    plinth({
      // Adapter for `vite build`; PLINTH_ADAPTER overrides it. App code never changes.
      adapter: "node",
      cloudflare: { name: "plinth-agent-example" },
    }),
  ],
});
