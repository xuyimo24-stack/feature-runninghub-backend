import { cp, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";

const projectRoot = resolve(import.meta.dirname, "..");
const source = resolve(projectRoot, "node_modules/@mediapipe/tasks-vision/wasm");
const packageManifest = JSON.parse(await readFile(resolve(projectRoot, "node_modules/@mediapipe/tasks-vision/package.json"), "utf8"));
const runtimeRoot = resolve(projectRoot, `public/vendor/mediapipe-tasks-vision/${packageManifest.version}`);
const target = resolve(runtimeRoot, "wasm");
const sourceModel = resolve(projectRoot, "public/vendor/mediapipe-tasks-vision/models/hand_landmarker.task");
const model = resolve(runtimeRoot, "models/hand_landmarker.task");

await stat(source);
await stat(sourceModel);
await mkdir(target, { recursive: true });
await mkdir(resolve(runtimeRoot, "models"), { recursive: true });
await cp(source, target, { recursive: true, force: true });
await cp(sourceModel, model, { force: true });

const gzipAsync = promisify(gzip);
const wasmFiles = (await readdir(target))
  .filter((fileName) => fileName.endsWith(".wasm"))
  .map((fileName) => resolve(target, fileName));
for (const filePath of [...wasmFiles, model]) {
  const compressed = await gzipAsync(await readFile(filePath), { level: 6 });
  await writeFile(`${filePath}.gz`, compressed);
}

console.log("MediaPipe browser runtime synchronized and compressed.");
