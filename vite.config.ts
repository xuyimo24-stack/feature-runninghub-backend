import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { readFileSync } from "node:fs";

const mediaPipeManifest = JSON.parse(readFileSync(new URL("./node_modules/@mediapipe/tasks-vision/package.json", import.meta.url), "utf8"));
const mediaPipeVersion = mediaPipeManifest.version;

export default defineConfig({
  plugins: [react()],
  define: {
    "import.meta.env.VITE_MEDIAPIPE_RUNTIME_VERSION": JSON.stringify(mediaPipeVersion),
  },
});
