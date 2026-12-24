import { desktopVersion } from "./scripts/desktop-version.mjs";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, link, lstat, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const here = import.meta.dirname;
const repo = resolve(here, "../..");

const { values } = parseArgs({ options: { dir: { type: "string" }, notes: { type: "string" }, windows: { type: "boolean" } } });
const dir = values.dir !== undefined ? resolve(values.dir) : resolve(repo, process.env.ALTER_DESKTOP_RELEASES || "data/gateway/desktop");

async function checksum(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

const version = desktopVersion(values.windows);
const arch = values.windows ? "x64" : "arm64";
const artifacts = (values.windows ? ["exe"] : ["zip", "dmg", "pkg"]).map(ext => ({ ext, name: `Alter-${version}-${arch}.${ext}` }));
let signer;
for (const { name } of artifacts) {
  const file = await stat(join(here, "release", name)).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!file?.isFile()) {
    throw new Error(`缺少 release/${name}，请先运行 pnpm -C apps/desktop package`);
  }
  if (values.windows) {
    if (process.platform !== "win32") throw new Error("请在 Windows 上验证签名并发布安装包");
    const { verifyWindowsInstaller } = await import("./src/windows-update.ts");
    signer = await verifyWindowsInstaller(join(here, "release", name), join(here, "release/win-unpacked/Alter.exe"), version);
  }
}

await mkdir(dir, { recursive: true });
const files = {};
for (const { ext, name } of artifacts) {
  const publishedName = name.replace("+", "_");
  const dest = join(dir, publishedName), temp = join(dir, `.${randomUUID()}.tmp`);
  try {
    await copyFile(join(here, "release", name), temp);
    const sha256 = await checksum(temp), { size } = await stat(temp);
    // Versioned URLs are immutable. A retry can reuse identical bytes.
    try { await link(temp, dest); }
    catch (error) {
      if (error.code !== "EEXIST") throw error;
      const existing = await lstat(dest);
      if (!existing.isFile() || existing.size !== size || await checksum(dest) !== sha256) {
        throw new Error(`${name} 已发布且内容不同，请提升版本号后重新打包`);
      }
    }
    files[ext] = { url: `/gateway/desktop/files/${publishedName}`, sha256, size };
  } finally { await rm(temp, { force: true }); }
}

const manifest = { version, signer, notes: values.notes, date: new Date().toISOString(), files: { [arch]: files } };
const temp = join(dir, `.${randomUUID()}.tmp`);
try {
  await writeFile(temp, JSON.stringify(manifest, null, 2) + "\n", { flag: "wx", flush: true });
  await rename(temp, join(dir, values.windows ? "latest-win-x64.json" : "latest.json"));
} finally { await rm(temp, { force: true }); }
console.log(`已发布 Alter ${version} → ${dir}`);
