// Renders the icons and DMG background with Electron: `electron build/art/render.cjs`.
const { execFileSync } = require("node:child_process");
const { mkdtempSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");

const out = path.join(__dirname, "..");
// Renders at the target pixel size directly (zoom), so nothing is upscaled.
async function shot(BrowserWindow, file, width, height, scale) {
  const win = new BrowserWindow({ show: false, width: width * scale, height: height * scale, useContentSize: true,
    transparent: true, frame: false, webPreferences: { offscreen: true, zoomFactor: scale } });
  await win.loadFile(file);
  await new Promise(r => setTimeout(r, 300));
  const image = await win.webContents.capturePage();
  win.destroy();
  return image.resize({ width: width * scale, height: height * scale }).toPNG();
}

const { app, BrowserWindow, nativeImage } = require("electron");
function writeWindowsIcon() {
  const icon = nativeImage.createFromPath(path.join(out, "icon.png"));
  if (icon.isEmpty()) throw new Error("找不到 Alter 图标源文件");
  const sizes = [16, 24, 32, 48, 64, 128, 256];
  const images = sizes.map(size => icon.resize({ width: size, height: size, quality: "best" }).toPNG());
  const directory = Buffer.alloc(6 + 16 * sizes.length);
  directory.writeUInt16LE(1, 2);
  directory.writeUInt16LE(sizes.length, 4);
  let offset = directory.length;
  for (const [index, size] of sizes.entries()) {
    const entry = 6 + 16 * index;
    directory[entry] = directory[entry + 1] = size % 256;
    directory.writeUInt16LE(1, entry + 4);
    directory.writeUInt16LE(32, entry + 6);
    directory.writeUInt32LE(images[index].length, entry + 8);
    directory.writeUInt32LE(offset, entry + 12);
    offset += images[index].length;
  }
  writeFileSync(path.join(out, "icon.ico"), Buffer.concat([directory, ...images]));
}
// Each shot closes its window; without this Electron quits after the first one.
app.on("window-all-closed", () => {});
app.whenReady().then(() => process.platform === "win32" ? writeWindowsIcon() : main(BrowserWindow))
  .then(() => app.quit()).catch(error => { console.error(error); app.exit(1); });

async function main(BrowserWindow) {
  for (const [suffix, scale] of [["", 1], ["@2x", 2]]) {
    writeFileSync(path.join(out, `trayTemplate${suffix}.png`), await shot(BrowserWindow, path.join(__dirname, "tray.html"), 16, 16, scale));
  }
  const tmp = mkdtempSync(path.join(tmpdir(), "alter-art-"));
  const iconset = path.join(tmp, "icon.iconset");
  require("node:fs").mkdirSync(iconset);
  const icon = await shot(BrowserWindow, path.join(__dirname, "icon.html"), 1024, 1024, 1);
  writeFileSync(path.join(out, "icon.png"), icon);
  writeWindowsIcon();
  for (const size of [16, 32, 128, 256, 512]) {
    for (const [suffix, px] of [["", size], ["@2x", size * 2]]) {
      execFileSync("sips", ["-z", String(px), String(px), path.join(out, "icon.png"), "--out", path.join(iconset, `icon_${size}x${size}${suffix}.png`)], { stdio: "ignore" });
    }
  }
  execFileSync("iconutil", ["-c", "icns", iconset, "-o", path.join(out, "icon.icns")]);
  writeFileSync(path.join(tmp, "bg.png"), await shot(BrowserWindow, path.join(__dirname, "background.html"), 540, 420, 1));
  writeFileSync(path.join(tmp, "bg@2x.png"), await shot(BrowserWindow, path.join(__dirname, "background.html"), 540, 420, 2));
  execFileSync("tiffutil", ["-cathidpicheck", path.join(tmp, "bg.png"), path.join(tmp, "bg@2x.png"), "-out", path.join(out, "background.tiff")]);
}
