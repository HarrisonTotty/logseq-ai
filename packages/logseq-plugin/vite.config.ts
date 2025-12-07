import { defineConfig } from "vite";
import logseqPlugin from "vite-plugin-logseq";

export default defineConfig({
  plugins: [logseqPlugin()],
  build: {
    target: "esnext",
    minify: "esbuild",
    lib: {
      entry: "src/main.ts",
      formats: ["iife"],
      name: "LogseqLain",
      fileName: () => "index.js",
    },
    rollupOptions: {
      external: ["@logseq/libs"],
      output: {
        globals: {
          "@logseq/libs": "logseq",
        },
      },
    },
  },
});
