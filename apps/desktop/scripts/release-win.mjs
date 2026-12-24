import { execFileSync, spawn } from "node:child_process";
import { createReadStream, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { officialHub } from "../src/hub.ts";
import { compareVersions, selectRelease, windowsFeed } from "../src/updater.ts";

// Windows PowerShell needs its own certificate provider, not the module path inherited from pwsh.
if (process.platform === "win32") delete process.env.PSModulePath;

const desktop = resolve(import.meta.dirname, "..");
const ssh = ["-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=15",
  "-o", "ServerAliveInterval=15", "SM"];
const read = file => readFileSync(join(desktop, file), "utf8");
const feed = "latest-win-x64.json";

async function publicManifest() {
  const response = await fetch(officialHub + windowsFeed(), { cache: "no-store", signal: AbortSignal.timeout(30000) });
  const data = await response.json();
  if (response.status === 404 && data.error === "Desktop release not found") return null;
  if (!response.ok || !selectRelease(data, "0.0.0", "x64", officialHub, "exe"))
    throw new Error("无法读取正式网关 Windows 更新清单");
  return data;
}

async function upload(file, manifest) {
  const source = Buffer.from(read("scripts/publish-win.py")).toString("base64");
  const metadata = Buffer.from(JSON.stringify(manifest)).toString("base64");
  const command = "python3 -c \"import base64;exec(base64.b64decode('" + source + "'))\" " + metadata;
  const child = spawn("ssh", [...ssh, command], { stdio: ["pipe", "inherit", "inherit"], windowsHide: true });
  const done = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => code === 0 ? resolve() : reject(new Error("SSH 发布失败，请检查远端版本和上传日志")));
  });
  await Promise.all([pipeline(createReadStream(file), child.stdin), done]);
}

async function main() {
  const { values } = parseArgs({ options: { check: { type: "boolean" }, notes: { type: "string" } } });
  if (process.platform !== "win32" || process.arch !== "x64") throw new Error("请在 Windows x64 上运行");
  if (Buffer.byteLength(values.notes ?? "") > 4096) throw new Error("更新说明最多 4096 字节");
  const remote = execFileSync("ssh", [...ssh,
    "set -e; cd ~/app-configs/alter/data/gateway/desktop; test -w .; test -w ..; python3 -c 'import sys; assert sys.version_info >= (3,11)'; if test -f " + feed + "; then cat " + feed + "; else echo null; fi"],
    { encoding: "utf8", timeout: 30000 });
  const current = JSON.parse(remote);
  const live = await publicManifest();
  if (current?.version !== live?.version || current?.files.x64.exe.sha256 !== live?.files.x64.exe.sha256)
    throw new Error("SM 目录与公开清单不一致，已停止发布");
  const local = JSON.parse(read("package.json")).version;
  const base = current && compareVersions(current.version, local) > 0 ? current.version : local;
  const parts = base.split(".");
  if (!/^\d+\.\d+\.\d+$/.test(base) || parts.some(n => Number(n) >= 65535)) throw new Error("请检查 Windows 版本号 " + base);
  const version = parts.slice(0, 2).join(".") + "." + (Number(parts[2]) + 1);
  console.log("SM 和正式网关检查通过。线上 Windows 版本 %s，待发布 %s", current?.version ?? "暂无", version);
  const thumbprint = process.env.ALTER_WINDOWS_CERT_SHA1?.toUpperCase();
  if (thumbprint) {
    if (!/^[A-F0-9]{40}$/.test(thumbprint) || current && current.signer !== thumbprint)
      throw new Error("签名证书指纹无效或与已发布版本不一致");
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "$cert = Get-ChildItem Cert:\\CurrentUser\\My,Cert:\\LocalMachine\\My -CodeSigningCert | Where-Object { $_.Thumbprint -eq '" + thumbprint +
      "' -and $_.HasPrivateKey -and $_.NotAfter -gt (Get-Date) }; if (!$cert) { throw 'Windows code signing certificate unavailable' }"]);
  } else if (!process.env.WIN_CSC_LINK && !process.env.CSC_LINK)
    throw new Error("缺少 Windows 签名证书。请配置 ALTER_WINDOWS_CERT_SHA1 或 WIN_CSC_LINK 和 WIN_CSC_KEY_PASSWORD，详见 apps/desktop/README.md");
  if (values.check) return console.log("已检测到签名配置。实际签名和证书校验在打包时执行。");

  const env = { ...process.env, ALTER_WINDOWS_VERSION: version, ALTER_DESKTOP_ALLOW_UNSIGNED: "0" };
  const run = (...args) => execFileSync(process.execPath, args, { cwd: desktop, env, stdio: "inherit" });
  const stage = mkdtempSync(join(tmpdir(), "alter-win-release-"));
  try {
    console.log("正在构建并签名 Alter " + version);
    run("package.mjs");
    run("release.mjs", "--windows", "--dir", stage, ...(values.notes ? ["--notes=" + values.notes] : []));
    const manifest = JSON.parse(readFileSync(join(stage, feed), "utf8"));
    if (manifest.version !== version || !/^[A-F0-9]{40}$/.test(manifest.signer) || current && current.signer !== manifest.signer)
      throw new Error("版本号或 Windows 签名证书不匹配，已停止上传");
    const exe = manifest.files.x64.exe;
    console.log("正在上传并校验安装包，大小 %d 字节", exe.size);
    await upload(join(stage, "Alter-" + version + "-x64.exe"), manifest);
    console.log("远端清单已切换，正在核对公开下载地址");
    const published = await publicManifest();
    const url = officialHub + exe.url;
    const result = await fetch(url, { method: "HEAD", redirect: "error", signal: AbortSignal.timeout(30000) });
    if (published?.version !== version || published.files.x64.exe.sha256 !== exe.sha256 ||
        published.files.x64.exe.url !== exe.url || !result.ok || Number(result.headers.get("content-length")) !== exe.size)
      throw new Error("远端已写入，但公开下载校验失败，请核查网关后再发布");
    console.log("Windows " + version + " 已上线 " + url);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
