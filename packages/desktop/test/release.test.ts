import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";

const exec = promisify(execFile);

test("publishes a manifest only after all three versioned artifacts are available", async () => {
  const root = await mkdtemp(join(tmpdir(), "alter-desktop-release-"));
  try {
    const app = join(root, "packages/desktop"), artifacts = join(app, "release"), dest = join(root, "published");
    const script = join(app, "release.mjs"), version = "0.1.1";
    await mkdir(artifacts, { recursive: true });
    await copyFile(join(import.meta.dirname, "../release.mjs"), script);
    await writeFile(join(app, "package.json"), JSON.stringify({ version }));
    const manifest = join(dest, "latest.json");
    const run = (...args: string[]) => exec(process.execPath, [script, ...args], { env: { ...process.env, ALTER_DESKTOP_RELEASES: dest } });
    await expect(run()).rejects.toThrow("请先运行 pnpm -C packages/desktop package");
    await expect(readdir(dest)).rejects.toMatchObject({ code: "ENOENT" });

    const files = {} as Record<string, { url: string; sha256: string; size: number }>;
    for (const ext of ["zip", "dmg", "pkg"]) {
      const name = `Alter-${version}-arm64.${ext}`, content = Buffer.from(`${ext} 安装包\0`);
      await writeFile(join(artifacts, name), content);
      files[ext] = { url: `/gateway/desktop/files/${name}`, sha256: createHash("sha256").update(content).digest("hex"), size: content.length };
    }
    await run("--notes", "修复更新流程");
    const published = await readFile(manifest, "utf8");
    expect(JSON.parse(published)).toEqual({ version, notes: "修复更新流程", date: expect.any(String), files: { arm64: files } });
    expect(new Date(JSON.parse(published).date).toISOString()).toBe(JSON.parse(published).date);
    expect((await readdir(dest)).sort()).toEqual(["Alter-0.1.1-arm64.dmg", "Alter-0.1.1-arm64.pkg", "Alter-0.1.1-arm64.zip", "latest.json"]);
    for (const ext of ["zip", "dmg", "pkg"]) {
      expect(await readFile(join(dest, `Alter-${version}-arm64.${ext}`))).toEqual(await readFile(join(artifacts, `Alter-${version}-arm64.${ext}`)));
    }

    await run();
    const beforeConflict = await readFile(manifest, "utf8");
    expect(JSON.parse(beforeConflict)).not.toHaveProperty("notes");
    await writeFile(join(artifacts, `Alter-${version}-arm64.zip`), "different contents");
    await expect(run("--notes", "不应发布")).rejects.toThrow("已发布且内容不同");
    expect(await readFile(manifest, "utf8")).toBe(beforeConflict);
    const other = join(root, "override");
    await run("--dir", other);
    expect(JSON.parse(await readFile(join(other, "latest.json"), "utf8")).version).toBe(version);
  } finally { await rm(root, { recursive: true, force: true }); }
});
