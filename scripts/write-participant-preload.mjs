import { readdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const projectRoot = resolve(import.meta.dirname, "..");
const distDir = resolve(projectRoot, "dist");
const packageManifest = JSON.parse(await readFile(resolve(projectRoot, "node_modules/@mediapipe/tasks-vision/package.json"), "utf8"));
const runtimeRoot = `/vendor/mediapipe-tasks-vision/${packageManifest.version}`;
const assetFiles = (await readdir(resolve(distDir, "assets")))
  .filter((fileName) => /\.(?:js|css)$/i.test(fileName))
  .map((fileName) => `/assets/${fileName}`);

await writeFile(resolve(distDir, "participant-preload-manifest.json"), JSON.stringify({
  version: `${packageManifest.version}-${Date.now()}`,
  assets: [
    ...assetFiles,
    `${runtimeRoot}/wasm/vision_wasm_internal.js`,
    `${runtimeRoot}/wasm/vision_wasm_internal.wasm`,
    `${runtimeRoot}/models/hand_landmarker.task`,
  ],
}, null, 2));

console.log("Participant preload manifest written.");
