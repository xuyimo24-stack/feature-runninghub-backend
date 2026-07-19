import { app, BrowserWindow, shell } from "electron";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const desktopDir = resolve(fileURLToPath(new URL(".", import.meta.url)));
let backendServer;

async function createWindow() {
  process.env.PORT = "0";
  process.env.MOTEXTURE_STORAGE_DIR = join(app.getPath("userData"), "storage");
  process.env.FRONTEND_DIST_DIR = resolve(desktopDir, "..", "dist");

  const { startBackendServer } = await import("../backend/src/server.mjs");
  const backend = await startBackendServer();
  backendServer = backend.server;

  const window = new BrowserWindow({
    width: 1440,
    height: 960,
    minWidth: 1180,
    minHeight: 760,
    title: "Motexture Prototype",
    backgroundColor: "#f5f1eb",
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });

  window.once("ready-to-show", () => window.show());
  await window.loadURL(`http://127.0.0.1:${backend.port}`);
}

app.whenReady().then(() => {
  void createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow();
  });
});

app.on("window-all-closed", () => {
  app.quit();
});

app.on("before-quit", () => {
  backendServer?.close();
});
