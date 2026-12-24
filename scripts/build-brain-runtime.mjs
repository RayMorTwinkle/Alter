import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { packBrainDirectory } from "@alter/node-protocol/brain-archive";

const root = resolve(import.meta.dirname, "..");
const entry = "apps/brain/src/main.ts";
const { values } = parseArgs({ options: { "web-dist": { type: "string" } } });
const gateway = resolve(root, process.env.ALTER_GATEWAY_DATA || "data/gateway");
const runtimeRoot = resolve(root, process.env.ALTER_BRAIN_RUNTIME || join(gateway, "brain-runtime"));
const windows = process.platform === "win32";
if (windows && process.arch !== "x64") throw new Error("Windows Brain packages currently target x64");
const output = windows ? join(runtimeRoot, "win32-x64") : runtimeRoot;
const web = resolve(root, values["web-dist"] || "apps/web/dist");
await stat(join(web, "index.html"));
await mkdir(output, { recursive: true });
const temp = await mkdtemp(join(output, ".build-"));
const stage = join(temp, "runtime");
const packages = new Map();
const links = {};
const archivePath = file => relative(stage, file).split(sep).join("/");
const readJson = async file => JSON.parse(await readFile(file, "utf8"));

async function dependency(from, name) {
  for (let parent = from; ; parent = dirname(parent)) {
    if (basename(parent) !== "node_modules") {
      try { return await realpath(join(parent, "node_modules", name)); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    if (parent === root || parent === dirname(parent)) return;
  }
}

// Recreate the installed production dependency graph, including resolved peer variants.
// Keep workspace sources outside node_modules so Node can strip their TypeScript types.
async function copyPackage(source) {
  const known = packages.get(source);
  if (known) return known;
  const meta = await readJson(join(source, "package.json"));
  const location = relative(root, source);
  const workspace = !isAbsolute(location) && /^(?:apps|packages|plugins)[/\\][^/\\]+$/.test(location);
  const target = join(stage, workspace ? location : join("node_modules", ".brain", String(packages.size), "node_modules", meta.name));
  packages.set(source, target);
  await cp(source, target, { recursive: true, verbatimSymlinks: true, filter: file => {
    const parts = relative(source, file).split(sep);
    if (parts.some(part => part === "node_modules" || /^\.env(?:\.|$)/i.test(part))) return false;
    if (!workspace) return !windows || !/\.(?:map|d\.[cm]?ts)$/.test(parts.at(-1));
    return !parts[0] || parts[0] === "package.json" || parts[0] === "alter-plugin.json" || parts[0] === "skills" || (parts[0] === "src" &&
      !parts.some(part => /^(?:test|tests|__tests__|__fixtures__)$|\.(?:test|spec)\.[cm]?[jt]sx?$/.test(part)));
  } });
  const required = { ...meta.dependencies, ...meta.peerDependencies };
  const optional = meta.optionalDependencies ?? {};
  for (const name of Object.keys({ ...required, ...optional }).sort()) {
    const installed = await dependency(source, name);
    if (!installed) {
      if (name in optional || meta.peerDependenciesMeta?.[name]?.optional) continue;
      throw new Error(`Missing production dependency ${meta.name} → ${name}`);
    }
    const dep = await copyPackage(installed);
    const link = join(target, "node_modules", name);
    await mkdir(dirname(link), { recursive: true });
    if (windows) links[archivePath(link)] = archivePath(dep);
    else await symlink(relative(dirname(link), dep), link, "dir");
  }
  return target;
}

try {
  await copyPackage(join(root, "apps/brain"));
  // Manifest entry points are loaded dynamically and have no static import from Brain.
  for (const dir of await readdir(join(root, "plugins"), { withFileTypes: true })) {
    if (!dir.isDirectory() || dir.name.startsWith("_")) continue;
    const base = join(root, "plugins", dir.name);
    if ((await readdir(base)).includes("alter-plugin.json")) await copyPackage(base);
  }
  if (windows) await writeFile(join(stage, ".brain-links.json"), JSON.stringify(links));
  await cp(web, join(stage, "apps/web/dist"), { recursive: true,
    filter: file => !/^\.env(?:\.|$)/i.test(basename(file)) });
  const archive = join(temp, "runtime.tgz");
  await packBrainDirectory(stage, archive);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(archive)) hash.update(chunk);
  const sha256 = hash.digest("hex");
  // Nodes update when this differs from their copy, so it must change with every build: the commit when known
  // (image builds have no .git and pass ALTER_COMMIT), otherwise the archive digest.
  let version = process.env.ALTER_COMMIT?.trim().slice(0, 12);
  if (!version) {
    try { version = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8" }).trim().slice(0, 12); }
    catch { version = sha256.slice(0, 12); }
  }
  await chmod(archive, 0o644);
  const { size } = await stat(archive);
  const changesFrom = process.env.ALTER_BUILD_FROM;
  const changeSubjects = process.env.ALTER_BUILD_SUBJECTS;
  const changes = changesFrom && changeSubjects ? { changesFrom, changeSubjects } : {};
  await writeFile(join(temp, "runtime.json"), JSON.stringify({ version, sha256, size, entry, ...changes }, null, 2) + "\n");
  await rename(archive, join(output, "runtime.tgz"));
  await rename(join(temp, "runtime.json"), join(output, "runtime.json"));
  console.log(`Brain runtime ${version}: ${size} bytes (${(size / 1024 / 1024).toFixed(2)} MiB)`);
} finally { await rm(temp, { recursive: true, force: true }); }
