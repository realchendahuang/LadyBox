import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

function tsUrlChunkPlugin(): Plugin {
  return {
    name: "ladybox-ts-url-chunk",
    enforce: "pre",
    apply: "build",
    load(id) {
      const queryIndex = id.indexOf("?");
      if (queryIndex === -1) return null;
      const cleanId = id.slice(0, queryIndex);
      const params = new URLSearchParams(id.slice(queryIndex + 1));
      if (!params.has("url") || !/\.(?:ts|mts|tsx)$/.test(cleanId)) {
        return null;
      }
      const refId = this.emitFile({
        type: "chunk",
        id: cleanId,
      });
      return `export default import.meta.ROLLUP_FILE_URL_${refId};`;
    },
  };
}

export default defineConfig({
  plugins: [tsUrlChunkPlugin(), react(), tailwindcss()],
  base: "/",
  build: {
    outDir: "../internal/workbench/web",
    emptyOutDir: true,
    rolldownOptions: {
      input: {
        desktop: "index.html",
      },
      treeshake: {
        moduleSideEffects: [
          {
            test: /[\\/]src[\\/]components[\\/]tone[\\/]/,
            sideEffects: false,
          },
        ],
      },
    },
  },
  server: {
    proxy: {
      "/api": {
        target: "http://localhost:17777",
        ws: true,
      },
    },
  },
});
