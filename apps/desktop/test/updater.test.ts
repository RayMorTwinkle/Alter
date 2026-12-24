import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { compareVersions, createUpdater, selectRelease, unpackUpdate, verifyArchive,
  type RunUpdateTool, type UpdateState } from "../src/updater.ts";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});
async function temp() {
  const dir = await mkdtemp(join(tmpdir(), "alter-updater-"));
  tempDirs.push(dir);
  return dir;
}

const archive = "example zip contents";
const sha256 = createHash("sha256").update(archive).digest("hex");
const zip = { url: "/gateway/desktop/files/Alter-0.1.1-arm64.zip", sha256, size: Buffer.byteLength(archive) };
const manifest = { version: "0.1.1", notes: "测试版本", date: "2026-12-05T08:00:00Z", files: { arm64: { zip } } };
const origin = "https://gateway.example.test";

test("compares SemVer precedence and validates version syntax", () => {
  const versions = ["1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta", "1.0.0-beta.2",
    "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0", "1.0.9", "1.0.10", "9007199254740992.0.0", "9007199254740993.0.0"];
  for (let i = 1; i < versions.length; i++) {
    expect(compareVersions(versions[i - 1]!, versions[i]!)).toBe(-1);
    expect(compareVersions(versions[i]!, versions[i - 1]!)).toBe(1);
  }
  expect(compareVersions("1.0.0+build.2", "1.0.0+build.1")).toBe(0);
  for (const invalid of ["1.0", "01.0.0", "1.0.0-beta.01", "1.0.0\n", "../1.0.0"]) {
    expect(() => compareVersions(invalid, "1.0.0")).toThrow("更新版本号无效");
  }
});

test("selects the new architecture's zip and resolves download URLs against the gateway origin", () => {
  const select = (data: unknown, current = "0.1.0", arch = "arm64") => selectRelease(data, current, arch, origin);
  expect(select(manifest)).toEqual({ version: "0.1.1", notes: "测试版本", zip: { ...zip, url: origin + zip.url } });
  expect(select({ version: "0.1.1" }, "0.1.1")).toBeNull();
  expect(() => select(manifest, "0.1.0", "x64")).toThrow("缺少 x64 安装包");
  const withZip = (patch: Partial<typeof zip>) => ({ ...manifest, files: { arm64: { zip: { ...zip, ...patch } } } });
  expect(select(withZip({ url: "https://downloads.example.test/a.zip", sha256: sha256.toUpperCase() }))?.zip)
    .toEqual({ ...zip, url: "https://downloads.example.test/a.zip" });
  for (const patch of [{ url: "file:///tmp/test.zip" }, { sha256: "bad" }, { size: 1.5 }]) {
    expect(() => select(withZip(patch))).toThrow("安装包信息无效");
  }
});

test("rejects files with incorrect size or SHA-256", async () => {
  const file = join(await temp(), "download.zip");
  await writeFile(file, archive);
  await expect(verifyArchive(file, zip)).resolves.toBeUndefined();
  await expect(verifyArchive(file, { ...zip, size: zip.size + 1 })).rejects.toThrow("大小校验失败");
  await expect(verifyArchive(file, { ...zip, sha256: "0".repeat(64) })).rejects.toThrow("SHA-256 校验失败");
});

function mockTools(installed: string, settings: { requirement?: string; version?: string; identifier?: string; badSignature?: boolean } = {}) {
  return vi.fn<RunUpdateTool>(async (command, args) => {
    let stdout = "", stderr = "";
    if (command.endsWith("/ditto")) await mkdir(join(args[3]!, "Alter.app"), { recursive: true });
    if (command.endsWith("/codesign")) {
      if (args[0] === "--verify" && settings.badSignature) throw new Error("unsigned");
      const requirement = args.at(-1) === installed ? "H\"00\"" : settings.requirement ?? "H\"00\"";
      if (args[0] === "-d") stderr = `Executable=different paths\ndesignated => identifier "top.raymor.alter" and certificate leaf = ${requirement}\n`;
    }
    if (command.endsWith("/plutil")) {
      stdout = args[1] === "CFBundleShortVersionString" ? settings.version ?? "0.1.1"
        : args.at(-1) === join(installed, "Contents", "Info.plist") ? "top.raymor.alter" : settings.identifier ?? "top.raymor.alter";
    }
    return { stdout, stderr };
  });
}

test("checks ditto output, signature, designated requirement and Info.plist before returning a bundle", async () => {
  const dir = await temp(), installed = join(dir, "Installed.app"), dest = join(dir, "extract");
  const file = join(dir, "download.zip");
  const run = mockTools(installed);
  await expect(unpackUpdate(file, dest, installed, manifest.version, run)).resolves.toBe(join(dest, "Alter.app"));
  expect(run).toHaveBeenCalledWith("/usr/bin/ditto", ["-x", "-k", file, dest]);
  expect(run).toHaveBeenCalledWith("/usr/bin/xattr", ["-dr", "-s", "com.apple.quarantine", join(dest, "Alter.app")]);
  expect(run).toHaveBeenCalledWith("/usr/bin/codesign", ["--verify", "--deep", "--strict", join(dest, "Alter.app")]);
  for (const [settings, message] of [
    [{ badSignature: true }, "代码签名无效"], [{ requirement: 'H"01"' }, "签名指定要求与当前版本不一致"],
    [{ identifier: "another.app" }, "App 标识与当前版本不一致"], [{ version: "0.1.2" }, "App 版本号与更新清单不一致"],
  ] as const) {
    await expect(unpackUpdate(file, dest, installed, manifest.version, mockTools(installed, settings))).rejects.toThrow(message);
  }
});

async function fixture() {
  const dir = await temp(), installed = join(dir, "Installed.app"), cache = join(dir, "updates");
  const executable = join(installed, "Contents/MacOS/Alter");
  const fetch = vi.fn(async (url: string) => url.endsWith("latest.json") ? Response.json(manifest) : new Response(archive));
  const change = vi.fn<(state: UpdateState) => void>(), replace = vi.fn(async () => {});
  return { installed, options: { current: "0.1.0", packaged: true, arch: "arm64", executable, cache,
    server: () => origin, fetch, change, replace, run: mockTools(installed) } };
}

test("downloads once, uses a verified cached zip after restart and installs a ready update", async () => {
  const { installed, options } = await fixture();
  await mkdir(join(options.cache, "0.0.9"), { recursive: true });
  const updater = createUpdater(options);
  await expect(updater.check()).resolves.toMatchObject({ status: "available", checkedAt: expect.any(Number), version: manifest.version });
  await vi.waitFor(() => expect(updater.status().status).toBe("ready"));
  expect(options.change).toHaveBeenCalledWith(expect.objectContaining({ status: "downloading", progress: 1 }));
  expect(await readdir(options.cache)).toEqual([manifest.version]);
  const restarted = createUpdater(options);
  await restarted.check();
  await vi.waitFor(() => expect(restarted.status().status).toBe("ready"));
  expect(options.fetch.mock.calls.filter(([url]) => url.endsWith(".zip"))).toHaveLength(1);
  await expect(restarted.install()).resolves.toBeNull();
  expect(options.replace).toHaveBeenCalledWith(expect.stringMatching(/Alter\.app$/), installed, manifest.version,
    'identifier "top.raymor.alter" and certificate leaf = H"00"');
});

test("removes a bad download and refuses installation", async () => {
  const { options } = await fixture();
  options.fetch.mockImplementation(async url => url.endsWith("latest.json") ? Response.json(manifest) : new Response("x".repeat(zip.size)));
  const updater = createUpdater(options);
  await updater.check();
  await vi.waitFor(() => expect(updater.status()).toMatchObject({ status: "error", error: "更新包 SHA-256 校验失败" }));
  await vi.waitFor(async () => expect(await readdir(join(options.cache, manifest.version))).toEqual([]));
  await expect(updater.install()).rejects.toThrow("更新尚未准备好");
  expect(options.replace).not.toHaveBeenCalled();
});

test("uses the Windows release feed and revalidates the installer before launching it", async () => {
  const { options } = await fixture();
  const exe = { ...zip, url: "/gateway/desktop/files/Alter-0.1.1-x64.exe" };
  const windows = { verify: vi.fn(async () => {}), replace: vi.fn(async () => {}) };
  options.fetch.mockImplementation(async url => url.startsWith(origin + "/gateway/desktop/files/latest-win-x64.json?check=")
    ? Response.json({ ...manifest, files: { x64: { exe } } }) : new Response(archive));
  const updater = createUpdater({ ...options, arch: "x64", windows });
  await updater.check();
  await vi.waitFor(() => expect(updater.status().status).toBe("ready"));
  await expect(updater.install()).resolves.toBeNull();
  expect(windows.verify).toHaveBeenCalledTimes(2);
  expect(windows.replace).toHaveBeenCalledWith(expect.stringMatching(/\.exe$/));
  expect(options.replace).not.toHaveBeenCalled();
});

test("reports no update as idle and development builds never download", async () => {
  const { options } = await fixture();
  const current = createUpdater({ ...options, current: manifest.version });
  await expect(current.check()).resolves.toMatchObject({ status: "idle", checkedAt: expect.any(Number), version: null });
  const development = createUpdater({ ...options, packaged: false });
  await expect(development.check()).resolves.toMatchObject({ status: "error", error: "开发版不支持自动更新" });
  await expect(development.install()).rejects.toThrow("开发版不支持自动更新");
  expect(options.fetch.mock.calls.every(([url]) => url.endsWith("latest.json"))).toBe(true);
});
