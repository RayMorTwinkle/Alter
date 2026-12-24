import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join, parse } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

// The shared files endpoint can cache immutable downloads for a year. Always request a fresh manifest.
export const windowsFeed = () => "/gateway/desktop/files/latest-win-x64.json?check=" + randomUUID();

export type UpdateState = {
  current: string;
  status: "idle" | "checking" | "available" | "downloading" | "ready" | "installing" | "error";
  version: string | null;
  notes: string | null;
  progress: number | null;
  checkedAt: number | null;
  error: string | null;
};

type Archive = { url: string; sha256: string; size: number };
type Release = { version: string; notes: string | null; zip: Archive };
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const digits = /^\d+$/;

function semver(version: string) {
  const match = versionPattern.exec(version);
  const pre = match?.[4]?.split(".");
  if (!match || match[0] !== version || pre?.some(id => digits.test(id) && id.length > 1 && id.startsWith("0"))) return;
  return { core: match.slice(1, 4), pre };
}

export function compareVersions(a: string, b: string) {
  const left = semver(a), right = semver(b);
  if (!left || !right) throw new Error("更新版本号无效");
  const numeric = (x: string, y: string) => x.length - y.length || (x > y ? 1 : x < y ? -1 : 0);
  for (const [index, x] of left.core.entries()) {
    const order = numeric(x, right.core[index]!);
    if (order) return Math.sign(order);
  }
  if (!left.pre || !right.pre) return Number(!left.pre) - Number(!right.pre);
  for (const [index, x] of left.pre.entries()) {
    const y = right.pre[index];
    if (y === undefined) return 1;
    if (x === y) continue;
    const xn = digits.test(x), yn = digits.test(y);
    return xn && yn ? Math.sign(numeric(x, y)) : xn !== yn ? (xn ? -1 : 1) : x > y ? 1 : -1;
  }
  return Math.sign(left.pre.length - right.pre.length);
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

export function selectRelease(value: unknown, current: string, arch: string, origin: string, extension = "zip"): Release | null {
  const manifest = record(value), version = manifest?.version;
  if (typeof version !== "string") throw new Error("更新清单缺少版本号");
  if (compareVersions(version, current) <= 0) return null;
  const zip = record(record(record(manifest?.files)?.[arch])?.[extension]);
  if (!zip) throw new Error(`更新清单缺少 ${arch} 安装包`);
  const { url, sha256, size } = zip;
  const target = typeof url === "string" && url.trim() ? URL.parse(url, origin) : null;
  if (!target || !["http:", "https:"].includes(target.protocol) || target.username || target.password ||
      typeof sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(sha256) ||
      typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) {
    throw new Error("更新清单中的安装包信息无效");
  }
  return { version, notes: typeof manifest?.notes === "string" ? manifest.notes : null,
    zip: { url: target.href, sha256: sha256.toLowerCase(), size } };
}

export async function verifyArchive(file: string, expected: Pick<Archive, "sha256" | "size">) {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size !== expected.size) throw new Error("更新包大小校验失败");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  if (hash.digest("hex") !== expected.sha256) throw new Error("更新包 SHA-256 校验失败");
}

export function runningBundle(executable: string) {
  for (let dir = dirname(executable); dir !== parse(dir).root; dir = dirname(dir)) {
    if (basename(dir).endsWith(".app")) return dir;
  }
  throw new Error("找不到当前运行的 Alter.app");
}

export type RunUpdateTool = (command: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;
const exec = promisify(execFile);
const runTool: RunUpdateTool = (command, args) => exec(command, args, { timeout: 120_000 });

async function verifyBundle(next: string, current: string, version: string, run: RunUpdateTool) {
  if (!(await lstat(next).catch(() => null))?.isDirectory()) throw new Error("更新包缺少 Alter.app");
  const codesign = "/usr/bin/codesign";
  try { await run(codesign, ["--verify", "--deep", "--strict", next]); }
  catch { throw new Error("新版本的 macOS 代码签名无效"); }

  async function requirement(bundle: string) {
    const { stdout, stderr } = await run(codesign, ["-d", "-r-", bundle]);
    const line = /^designated => .+$/m.exec(stdout + "\n" + stderr)?.[0];
    if (!line) throw new Error("缺少签名指定要求");
    return line;
  }
  const [oldRequirement, newRequirement] = await Promise.all([requirement(current), requirement(next)])
    .catch(() => { throw new Error("无法读取 Alter 的签名指定要求"); });
  if (oldRequirement !== newRequirement) throw new Error("新版本的签名指定要求与当前版本不一致");

  const plist = async (bundle: string, key: string) => {
    const file = join(bundle, "Contents", "Info.plist");
    return (await run("/usr/bin/plutil", ["-extract", key, "raw", "-expect", "string", "-o", "-", file])).stdout.trimEnd();
  };
  const [oldId, newId, newVersion] = await Promise.all([
    plist(current, "CFBundleIdentifier"), plist(next, "CFBundleIdentifier"), plist(next, "CFBundleShortVersionString"),
  ]).catch(() => { throw new Error("无法读取 Alter 的 Info.plist"); });
  if (!oldId || oldId !== newId) throw new Error("新版本的 App 标识与当前版本不一致");
  if (newVersion !== version) throw new Error("新版本的 App 版本号与更新清单不一致");
  return newRequirement.slice("designated => ".length);
}

export async function unpackUpdate(zip: string, dest: string, current: string, version: string, run = runTool) {
  try { await run("/usr/bin/ditto", ["-x", "-k", zip, dest]); }
  catch { throw new Error("无法解压 Alter 更新包"); }
  const bundle = join(dest, "Alter.app");
  if (!(await lstat(bundle).catch(() => null))?.isDirectory()) throw new Error("更新包缺少 Alter.app");
  // Absent quarantine attributes are normal, so signature checks run even when xattr reports an error.
  await run("/usr/bin/xattr", ["-dr", "-s", "com.apple.quarantine", bundle]).catch(() => {});
  await verifyBundle(bundle, current, version, run);
  return bundle;
}

type UpdaterOptions = {
  current: string; packaged: boolean; arch: string; executable: string; cache: string;
  server: () => string; fetch: (url: string, init: RequestInit) => Promise<Response>; change: (state: UpdateState) => void;
  replace: (bundle: string, current: string, version: string, requirement: string) => Promise<void>;
  windows?: { verify: (file: string, version: string) => Promise<void>; replace: (file: string) => Promise<void> };
  previousError?: string; run?: RunUpdateTool;
};

const developmentError = "开发版不支持自动更新";

export function createUpdater(options: UpdaterOptions) {
  const { current, cache, change, packaged, run = runTool } = options;
  let state: UpdateState = { current, status: options.previousError ? "error" : "idle", version: null, notes: null,
    progress: null, checkedAt: null, error: options.previousError ?? null };
  let checking: Promise<UpdateState> | undefined;
  let downloading: Promise<void> | undefined;
  let ready: { version: string; sha256: string; size: number; bundle: string } | undefined;
  const extension = options.windows ? "exe" : "zip";

  function update(patch: Partial<UpdateState>) {
    state = { ...state, ...patch };
    change(state);
    return state;
  }

  async function prune(keep: string, inclusive = false) {
    try {
      for (const entry of await readdir(cache, { withFileTypes: true })) {
        if (!entry.isDirectory() || !semver(entry.name)) continue;
        const order = compareVersions(entry.name, keep);
        if (order < 0 || (inclusive && order === 0)) await rm(join(cache, entry.name), { recursive: true, force: true });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("清理旧更新缓存失败", error);
    }
  }

  async function download({ version, zip: artifact }: Release) {
    const dir = join(cache, version);
    const file = join(dir, `${artifact.sha256}.${extension}`), partial = file + "." + randomUUID() + ".part";
    let extracted: string | undefined;
    try {
      update({ status: "downloading", progress: 0 });
      await mkdir(dir, { recursive: true, mode: 0o700 });
      if (!await verifyArchive(file, artifact).then(() => true, () => false)) {
        await rm(file, { force: true });
        const response = await options.fetch(artifact.url, { credentials: "omit", signal: AbortSignal.timeout(30 * 60_000) });
        if (!response.ok || !response.body) throw new Error(`下载更新包失败（HTTP ${response.status}）`);
        let bytes = 0, last = 0;
        await pipeline(response.body, async function* (source) {
          for await (const chunk of source) {
            bytes += chunk.length;
            if (bytes > artifact.size) throw new Error("更新包大小校验失败");
            const now = Date.now();
            if (now - last >= 100 || bytes === artifact.size) {
              last = now;
              update({ progress: bytes / artifact.size });
            }
            yield chunk;
          }
        }, createWriteStream(partial, { flags: "wx", mode: 0o600 }));
        await verifyArchive(partial, artifact);
        await rename(partial, file);
      }
      await prune(version);
      update({ progress: 1 });
      if (options.windows) {
        await options.windows.verify(file, version);
        ready = { version, sha256: artifact.sha256, size: artifact.size, bundle: file };
        update({ status: "ready", progress: null });
        return;
      }
      const installed = runningBundle(options.executable);
      const unpacked = join(dir, `app-${artifact.sha256}`), bundle = join(unpacked, "Alter.app");
      if (!await verifyBundle(bundle, installed, version, run).then(() => true, () => false)) {
        await rm(unpacked, { recursive: true, force: true });
        extracted = await mkdtemp(join(dir, "unpacked-"));
        await unpackUpdate(file, extracted, installed, version, run);
        try { await rename(extracted, unpacked); }
        catch (error) {
          if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
          await verifyBundle(bundle, installed, version, run);
        }
      }
      ready = { version, sha256: artifact.sha256, size: artifact.size, bundle };
      update({ status: "ready", progress: null });
    } catch (error) {
      console.error("准备桌面更新失败", error);
      update({ status: "error", progress: null, error: knownError(error, "无法下载或准备更新包，请检查网络和磁盘空间") });
    } finally {
      if (extracted) await rm(extracted, { recursive: true, force: true }).catch(() => {});
      await rm(partial, { force: true }).catch(() => {});
    }
  }

  async function checkLatest() {
    update({ status: "checking", version: null, notes: null, error: null });
    try {
      const origin = new URL(options.server()).origin;
      const feed = options.windows ? windowsFeed() : "/gateway/desktop/latest.json";
      const response = await options.fetch(origin + feed, {
        cache: "no-store", credentials: "omit", signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok && response.status !== 404) throw new Error(`检查更新失败（HTTP ${response.status}）`);
      const manifest: unknown = response.status === 404 ? null : await response.json().catch(() => { throw new Error("无法解析更新清单"); });
      const release = response.status === 404 ? null : selectRelease(manifest, current, options.arch, origin, extension);
      const checkedAt = Date.now();
      if (!release) {
        ready = undefined;
        if (packaged) await prune(current, true);
        return update({ status: "idle", checkedAt });
      }
      const { version, notes, zip } = release;
      if (!packaged) return update({ status: "error", version, notes, checkedAt, error: developmentError });
      const cached = ready && await lstat(ready.bundle).catch(() => null);
      if (ready?.version === version && ready.sha256 === zip.sha256 && ready.size === zip.size &&
          (options.windows ? cached?.isFile() : cached?.isDirectory())) {
        return update({ status: "ready", version, notes, checkedAt });
      }
      const available = update({ status: "available", version, notes, checkedAt });
      downloading = download(release).finally(() => { downloading = undefined; });
      return available;
    } catch (error) {
      console.error("检查桌面更新失败", error);
      return update({ status: "error", checkedAt: Date.now(), error: knownError(error, "无法检查更新，请检查服务器连接") });
    }
  }

  return {
    status: () => state,
    check(): Promise<UpdateState> {
      if (checking) return checking;
      if (downloading || state.status === "installing") return Promise.resolve(state);
      checking = checkLatest().finally(() => { checking = undefined; });
      return checking;
    },
    async install(): Promise<null> {
      if (!packaged) throw new Error(developmentError);
      if (!ready || state.status !== "ready") throw new Error("更新尚未准备好");
      const { bundle, version } = ready;
      update({ status: "installing", error: null });
      try {
        if (options.windows) {
          await verifyArchive(bundle, ready);
          await options.windows.verify(bundle, version);
          await options.windows.replace(bundle);
          return null;
        }
        const installed = runningBundle(options.executable);
        const requirement = await verifyBundle(bundle, installed, version, run).catch(error => {
          ready = undefined;
          throw error;
        });
        await options.replace(bundle, installed, version, requirement);
        return null;
      } catch (error) {
        console.error("安装桌面更新失败", error);
        const reason = knownError(error, "无法启动更新安装，请查看更新日志");
        update({ status: "error", error: reason });
        throw new Error(reason);
      }
    },
  };
}

function knownError(error: unknown, fallback: string) {
  return error instanceof Error && /^[\u4e00-\u9fff]/.test(error.message) ? error.message : fallback;
}
