import { defineConfig } from "vite";
import { plinth } from "plinthjs/vite";
export default defineConfig({ logLevel: "warn", plugins: [plinth({ aws: { name: "plinth-fixture" } })] });
