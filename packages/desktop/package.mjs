// Builds Alter.app, signs it with the fixed self-signed identity, and produces the DMG, pkg and update zip.
// One-time setup: scripts/signing-identity.sh. Output: release/.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { Arch, build, Platform } from "electron-builder";
import { harnessPackages } from "./src/harnesses.ts";

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, "dist"), stage = join(here, "stage");
const windows = process.platform === "win32";
const arch = process.env.ALTER_DESKTOP_ARCH || (windows ? "x64" : "arm64");
if (windows && (arch !== "x64" || process.arch !== "x64")) throw new Error("Windows 桌面版需要在 Windows x64 上打包");
if (!windows && process.platform !== "darwin") throw new Error("请在目标平台上打包 Alter");
const signing = process.env.ALTER_SIGNING_DIR || join(homedir(), ".alter-signing");
const keychain = join(signing, "alter-signing.keychain-db");
const identity = "Alter Self-Signed";
if (!windows && !existsSync(keychain)) throw new Error("缺少签名身份，先运行 scripts/signing-identity.sh");

execFileSync(process.execPath, [join(here, "build.mjs")], { stdio: "inherit" });

// Package from a staging directory holding only the bundled scripts, so electron-builder does not
// walk the pnpm workspace for dependencies that are already inlined.
const electronDir = dirname(createRequire(import.meta.url).resolve("electron/package.json"));
const electronDist = join(electronDir, "dist");
if (windows && !existsSync(join(electronDist, "electron.exe"))) {
  execFileSync(process.execPath, [join(electronDir, "install.js")], { stdio: "inherit" });
}
const pi = join(dist, "pi");
if (windows) {
  mkdirSync(pi, { recursive: true });
  execFileSync(process.execPath, [join(dist, "npm/bin/npm-cli.js"), "install", "--prefix", pi,
    "--no-save", "--package-lock=false", "--omit=dev", "--audit=false", "--fund=false", harnessPackages.pi], { stdio: "inherit" });
}
const { version } = JSON.parse(readFileSync(join(here, "package.json"), "utf8"));
rmSync(stage, { recursive: true, force: true });
mkdirSync(stage);
for (const file of ["main.cjs", "preload.cjs"]) cpSync(join(dist, file), join(stage, file));
// DMG contents must live under the project root; `files` below keeps it out of the app itself.
if (!windows) cpSync(join(here, "build/安装说明.txt"), join(stage, "安装说明.txt"));
writeFileSync(join(stage, "package.json"), JSON.stringify({ name: "alter", productName: "Alter", version, main: "main.cjs" }));

function sign(app) {
  execFileSync("security", ["unlock-keychain", "-p", readFileSync(join(signing, "password"), "utf8").trim(), keychain]);
  // codesign only finds identities on the user's keychain search list; add ours just for the signature.
  const searchList = execFileSync("security", ["list-keychains", "-d", "user"], { encoding: "utf8" })
    .split("\n").map(line => line.trim().replace(/^"|"$/g, "")).filter(Boolean);
  execFileSync("security", ["list-keychains", "-d", "user", "-s", ...searchList, keychain]);
  try {
    // --deep reaches the Electron frameworks and helper apps; one certificate for all keeps TCC grants stable.
    execFileSync("codesign", ["--force", "--deep", "--timestamp=none", "--keychain", keychain, "--sign", identity, app], { stdio: "inherit" });
  } finally {
    execFileSync("security", ["list-keychains", "-d", "user", "-s", ...searchList]);
  }
  execFileSync("codesign", ["--verify", "--deep", "--strict", app], { stdio: "inherit" });
}

await build({
  // Without this electron-builder collects packages/desktop's workspace dependencies (190 MB of agent SDK binaries).
  projectDir: stage,
  targets: windows ? Platform.WINDOWS.createTarget(["nsis"], Arch.x64) : Platform.MAC.createTarget(["dmg", "pkg", "zip"], Arch[arch]),
  config: {
    appId: "top.raymor.alter",
    productName: "Alter",
    directories: { output: join(here, "release"), buildResources: join(here, "build") },
    extraResources: [{ from: join(dist, "alter-node.mjs"), to: "alter-node.mjs" },
      ...(windows ? ["icon.ico"] : ["trayTemplate.png", "trayTemplate@2x.png"]).map(file => ({ from: join(here, "build", file), to: file }))],
    // Reuse the Electron already installed for development instead of downloading it again.
    electronDist,
    electronVersion: JSON.parse(readFileSync(join(electronDir, "package.json"), "utf8")).version,
    files: ["main.cjs", "preload.cjs", "package.json"],
    asar: true,
    npmRebuild: false,
    artifactName: "Alter-${version}-${arch}.${ext}",
    win: { icon: join(here, "build/icon.ico"), forceCodeSigning: process.env.ALTER_DESKTOP_ALLOW_UNSIGNED !== "1" },
    nsis: { oneClick: true, perMachine: false, runAfterFinish: true, include: join(here, "build/installer.nsh") },
    mac: { icon: join(here, "build/icon.icns"), category: "public.app-category.productivity", identity: null,
      hardenedRuntime: false, gatekeeperAssess: false, darkModeSupport: true },
    afterPack: context => {
      if (windows) {
        cpSync(pi, join(context.appOutDir, "resources/pi"), { recursive: true });
        return;
      }
      const app = join(context.appOutDir, "Alter.app");
      // electron-builder always drops node_modules from extraResources, and npm needs its bundled ones.
      cpSync(join(dist, "npm"), join(app, "Contents/Resources/npm"), { recursive: true, verbatimSymlinks: true });
      sign(app);
    },
    dmg: {
      title: "Alter", background: join(here, "build/background.tiff"), iconSize: 80,
      // Height adds the title bar to the 420 px background.
      window: { width: 540, height: 448 },
      contents: [{ x: 140, y: 160, type: "file" }, { x: 400, y: 160, type: "link", path: "/Applications" },
        { x: 420, y: 48, type: "file", path: join(stage, "安装说明.txt") }],
    },
    pkg: { installLocation: "/Applications", isRelocatable: false, isVersionChecked: false },
    publish: null,
  },
});
