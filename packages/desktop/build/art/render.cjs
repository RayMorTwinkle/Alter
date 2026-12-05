// Renders the icon and DMG background with Electron: `electron build/art/render.cjs`.
const { app, BrowserWindow } = require("electron");
const { execFileSync } = require("node:child_process");
const { mkdtempSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");

const out = path.join(__dirname, "..");
// Renders at the target pixel size directly (zoom), so nothing is upscaled.
async function shot(file, width, height, scale) {
  const win = new BrowserWindow({ show: false, width: width * scale, height: height * scale, useContentSize: true,
    transparent: true, frame: false, webPreferences: { offscreen: true, zoomFactor: scale } });
  await win.loadFile(file);
  await new Promise(r => setTimeout(r, 300));
  const image = await win.webContents.capturePage();
  win.destroy();
  return image.resize({ width: width * scale, height: height * scale }).toPNG();
}

// Each shot closes its window; without this Electron quits after the first one.
app.on("window-all-closed", () => {});
app.whenReady().then(main).catch(error => { console.error(error); app.exit(1); });
async function main() {
  const tmp = mkdtempSync(path.join(tmpdir(), "alter-art-"));
  const iconset = path.join(tmp, "icon.iconset");
  require("node:fs").mkdirSync(iconset);
  const icon = await shot(path.join(__dirname, "icon.html"), 1024, 1024, 1);
  writeFileSync(path.join(out, "icon.png"), icon);
  for (const size of [16, 32, 128, 256, 512]) {
    for (const [suffix, px] of [["", size], ["@2x", size * 2]]) {
      execFileSync("sips", ["-z", String(px), String(px), path.join(out, "icon.png"), "--out", path.join(iconset, `icon_${size}x${size}${suffix}.png`)], { stdio: "ignore" });
    }
  }
  execFileSync("iconutil", ["-c", "icns", iconset, "-o", path.join(out, "icon.icns")]);
  writeFileSync(path.join(tmp, "bg.png"), await shot(path.join(__dirname, "background.html"), 540, 420, 1));
  writeFileSync(path.join(tmp, "bg@2x.png"), await shot(path.join(__dirname, "background.html"), 540, 420, 2));
  execFileSync("tiffutil", ["-cathidpicheck", path.join(tmp, "bg.png"), path.join(tmp, "bg@2x.png"), "-out", path.join(out, "background.tiff")]);
  app.quit();
}
