import { mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { lockedSkill, parseSkill, skillInstructions, validSkillName, validSkillPath } from "./skills.ts";
import { binarySkillText, copySkillTree, fileStat, mainSkillFile, nodeSkillExport, readSkillText, requireDirectory, scanSkill,
  SkillError, skillFileLimit, skillPath, writeSkillText, type SkillTree } from "./skill-files.ts";
import type { openSettings } from "./settings.ts";

type Author = "user" | "alter";
type Source = "builtin" | "user";
export type SkillSummary = { name: string; description: string; source: Source; pluginId?: string; overrides: boolean;
  enabled: boolean; locked: boolean; files: string[]; updatedAt: number | null; updatedBy: Author | null; error?: string };
type HistoryEntry = { id: string; at: number; by: Author };
type Skill = { folder: string; tree: SkillTree; pluginId?: string; content?: string; meta?: ReturnType<typeof parseSkill>; error?: string };
type Snapshot = { skills: Map<string, Skill>; disabled: Set<string>; bundled: Map<string, Skill>; user: Map<string, Skill> };

const historyId = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)-(user|alter)$/;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const missing = () => new SkillError(404, "Skill not found");

async function scanEntry(name: string, folder: string, cached?: Skill, pluginId?: string) {
  const tree = await scanSkill(folder);
  if (!tree.stamp) return;
  if (cached?.tree.stamp === tree.stamp) return cached;
  const skill: Skill = { folder, tree, pluginId };
  try {
    if (!tree.files.includes(mainSkillFile)) throw new Error("Missing regular SKILL.md");
    skill.content = await readSkillText(join(folder, mainSkillFile));
    skill.meta = parseSkill(name, skill.content);
  } catch (error) {
    skill.error = message(error);
    console.warn(`Skipping invalid skill ${JSON.stringify(name)}: ${skill.error}`);
  }
  return skill;
}

async function scanDirectory(root: string, previous: Map<string, Skill>, user = false) {
  const result = new Map<string, Skill>();
  if (!await requireDirectory(root)) return result;
  for (const entry of (await readdir(root, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const { name } = entry;
    if (!entry.isDirectory() || name.startsWith(".") || (user && name === lockedSkill)) continue;
    const skill = await scanEntry(name, join(root, name), previous.get(name));
    if (skill) result.set(name, skill);
  }
  return result;
}

const visible = (skill: Skill, path: string, admin: boolean) =>
  path === mainSkillFile || !!skill.meta && (admin || !skill.meta.restricted.some(file => path === file || path.startsWith(file + "/")));

function includesDirectory(parent: string, child: string) {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
}

export function openSkills(builtinRoot: string, dir: string | undefined, admin: boolean,
    settings: Pick<ReturnType<typeof openSettings>, "disabledSkills" | "patch">, now = Date.now) {
  const root = dir && join(resolve(dir), "skills");
  const history = root && join(root, ".history");
  const userRoot = root && !includesDirectory(builtinRoot, root) && !includesDirectory(root, builtinRoot) ? root : undefined;
  const heldHistory = userRoot && join(userRoot, "..", ".skill-history-staging");
  const publish = dir && nodeSkillExport(join(dir, "node-skills"));
  const pluginFolders = new Map<string, readonly string[]>();
  let pluginSkills = new Map<string, Skill>();
  let builtin = new Map<string, Skill>(), user = new Map<string, Skill>();
  let queue: Promise<unknown> = Promise.resolve();
  function serial<T>(fn: () => Promise<T>) {
    const next = queue.then(fn);
    queue = next.catch(() => {});
    return next;
  }

  function writableRoot() {
    if (!userRoot) throw new SkillError(409, "Instance skills directory is unavailable");
    return userRoot;
  }
  function validateName(name: string) {
    if (!validSkillName(name)) throw new SkillError(400, "Invalid skill name");
  }
  function writableName(name: string) {
    validateName(name);
    if (name === lockedSkill) throw new SkillError(400, "alter is locked");
    return join(writableRoot(), name);
  }
  function inspectContent(name: string, content: string) {
    if (binarySkillText(content)) throw new SkillError(400, "SKILL.md must be UTF-8 text");
    try { parseSkill(name, content); }
    catch (error) { throw new SkillError(400, message(error)); }
  }

  async function restoreHeldHistory() {
    if (!heldHistory || !history || !userRoot || !await requireDirectory(heldHistory)) return;
    // Recovery also runs after a restart that interrupted a general shell command.
    await requireDirectory(userRoot, true);
    await rm(history, { recursive: true, force: true });
    await rename(heldHistory, history);
  }

  async function scan(): Promise<Snapshot> {
    await restoreHeldHistory();
    builtin = await scanDirectory(builtinRoot, builtin);
    user = userRoot ? await scanDirectory(userRoot, user, true) : new Map();
    const bundled = new Map(builtin);
    const scanned = new Map<string, Skill>();
    for (const id of [...pluginFolders.keys()].sort()) {
      for (const folder of pluginFolders.get(id)!) {
        const name = basename(folder);
        if (bundled.has(name) || !(await fileStat(folder))?.isDirectory()) continue;
        const previous = pluginSkills.get(name);
        const cached = previous?.pluginId === id && previous.folder === folder ? previous : undefined;
        const skill = await scanEntry(name, folder, cached, id);
        if (skill) { bundled.set(name, skill); scanned.set(name, skill); }
      }
    }
    pluginSkills = scanned;
    const skills = new Map([...bundled, ...user].sort(([a], [b]) => a.localeCompare(b)));
    return { bundled, user, skills, disabled: new Set(settings.disabledSkills) };
  }
  function active({ skills, disabled }: Snapshot) {
    return [...skills].filter(([name, skill]) => skill.meta && !disabled.has(name));
  }
  async function refresh() {
    const snapshot = await scan();
    if (publish) {
      const enabled = active(snapshot);
      const key = JSON.stringify(enabled.map(([name, skill]) => [name, skill.folder, skill.tree.stamp]));
      await publish(key, async version => {
        for (const [name, skill] of enabled) {
          await copySkillTree(skill.folder, join(version, name), skill.tree, path => visible(skill, path, admin));
        }
      }).catch(error => console.warn("Could not export node skills", error));
    }
    return snapshot;
  }

  async function historyFolder(name: string, create = false) {
    if (!userRoot || !history || !await requireDirectory(userRoot, create) || !await requireDirectory(history, create)) return;
    const folder = join(history, name);
    if (await requireDirectory(folder, create)) return folder;
  }
  async function entries(folder?: string) {
    const versions: HistoryEntry[] = [];
    if (folder) for (const file of await readdir(folder, { withFileTypes: true })) {
      const match = file.isDirectory() && historyId.exec(file.name);
      if (!match) continue;
      const at = Date.parse(match[1]!);
      if (Number.isFinite(at)) versions.push({ id: file.name, at, by: match[2] as Author });
    }
    return versions.sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
  }
  async function saveHistory(name: string, staged: string, by: Author) {
    const folder = (await historyFolder(name, true))!;
    const versions = await entries(folder);
    const at = Math.max(now(), (versions[0]?.at ?? -Infinity) + 1);
    const saved = join(folder, new Date(at).toISOString() + "-" + by);
    await rename(staged, saved);
    return { saved, prune: async () => {
      for (const { id } of versions.slice(19)) await rm(join(folder, id), { recursive: true, force: true });
    } };
  }
  async function recordAuthor(name: string, skill: Skill | undefined, by: Author) {
    const folder = await historyFolder(name, !!skill);
    if (!folder) return;
    const file = join(folder, ".updated.json");
    if (skill) await writeSkillText(file, JSON.stringify({ stamp: skill.tree.stamp, by }));
    else await rm(file, { force: true });
  }
  async function updatedBy(name: string, skill: Skill, source: Source): Promise<Author | null> {
    if (source === "builtin") return null;
    const folder = await historyFolder(name).catch(() => undefined);
    if (!folder) return null;
    try {
      const row = JSON.parse(await readSkillText(join(folder, ".updated.json")));
      return row.stamp === skill.tree.stamp && (row.by === "user" || row.by === "alter") ? row.by : null;
    } catch { return null; }
  }
  async function summary(snapshot: Snapshot, name: string): Promise<SkillSummary> {
    const skill = snapshot.skills.get(name);
    if (!skill) throw missing();
    const source = snapshot.user.has(name) ? "user" : "builtin";
    return { name, description: skill.meta?.description ?? "", source, ...(skill.pluginId && { pluginId: skill.pluginId }),
      overrides: source === "user" && snapshot.bundled.has(name),
      enabled: !snapshot.disabled.has(name), locked: name === lockedSkill,
      files: skill.tree.files.filter(path => path !== mainSkillFile && visible(skill, path, admin)),
      updatedAt: skill.tree.updatedAt, updatedBy: await updatedBy(name, skill, source), ...(skill.error && { error: skill.error }) };
  }
  function userSkill(snapshot: Snapshot, name: string) {
    const skill = snapshot.user.get(name);
    if (!skill && snapshot.bundled.has(name)) throw new SkillError(409, "Copy the built-in skill first");
    if (!skill) throw missing();
    return skill;
  }

  async function scratch() {
    // Stage away from the scanned tree and keep renames on the same filesystem as the instance.
    return mkdtemp(join(resolve(writableRoot(), ".."), ".skill-write-"));
  }
  async function edit(name: string, apply: (target: string, snapshot: Snapshot, temp: string) => Promise<unknown>) {
    const target = writableName(name);
    const snapshot = await scan();
    const previous = snapshot.user.get(name);
    await requireDirectory(writableRoot(), true);
    // Reject symbolic links or non-directories even if they are absent from the catalog.
    if (await requireDirectory(target) && !previous) throw new SkillError(400, "Skill directory path does not match its name");
    const temp = await scratch();
    try {
      const before = join(temp, "before");
      let saved: Awaited<ReturnType<typeof saveHistory>> | undefined;
      if (previous) {
        await copySkillTree(previous.folder, before, previous.tree);
        saved = await saveHistory(name, before, "user");
      }
      try { await apply(target, snapshot, temp); }
      catch (error) {
        if (saved && previous?.tree.stamp === (await scanSkill(target)).stamp) {
          await rm(saved.saved, { recursive: true, force: true });
        } else await saved?.prune();
        throw error;
      }
      await saved?.prune();
      const updated = await refresh();
      await recordAuthor(name, updated.user.get(name), "user");
      return updated;
    } finally { await rm(temp, { force: true, recursive: true }); }
  }

  async function version(name: string, id: string) {
    validateName(name);
    const folder = await historyFolder(name);
    const entry = (await entries(folder)).find(entry => entry.id === id);
    if (!folder || !entry) throw new SkillError(404, "Skill version not found");
    return { entry, path: join(folder, entry.id) };
  }

  function shell<T>(command: () => Promise<T>, target?: string) {
    return serial(async () => {
      if (!userRoot) return { result: await command(), changedSkills: [], skillErrors: {} };
      const before = await scan();
      const temp = await scratch();
      try {
        const candidates = target ? [...before.user].filter(([name]) => name === target) : [...before.user];
        for (const [name, skill] of candidates) await copySkillTree(skill.folder, join(temp, name), skill.tree);
        if (!target && heldHistory && history) {
          // General approved commands can replace the entire skills directory.
          if (await requireDirectory(history)) await rename(history, heldHistory);
          else await requireDirectory(heldHistory, true);
        }
        let result: T;
        let failed: { error: unknown } | undefined;
        try { result = await command(); }
        catch (error) { failed = { error }; }
        const after = await scan();
        const changedSkills = [...new Set([...before.user.keys(), ...after.user.keys()])]
          .filter(name => before.user.get(name)?.tree.stamp !== after.user.get(name)?.tree.stamp).sort();
        const skillErrors: Record<string, string> = Object.create(null);
        for (const name of changedSkills) {
          const skill = after.user.get(name);
          if (!validSkillName(name)) { skillErrors[name] = skill?.error ?? "Invalid skill name"; continue; }
          const staged = join(temp, name);
          if ((await fileStat(staged))?.isDirectory()) await (await saveHistory(name, staged, "alter")).prune();
          await recordAuthor(name, skill, "alter");
          if (skill?.error) skillErrors[name] = skill.error;
        }
        if (changedSkills.length) await refresh();
        if (failed) throw failed.error;
        return { result: result!, changedSkills, skillErrors };
      } finally { await rm(temp, { recursive: true, force: true }); }
    });
  }

  return {
    refresh: () => serial(refresh), settled: () => queue, shell, writable: !!userRoot,
    setPluginSkills: (id: string, folders?: readonly string[]) => serial(async () => {
      if (pluginFolders.get(id) === folders) return;
      if (folders) {
        for (const folder of folders) {
          const name = basename(folder);
          if (!isAbsolute(folder) || !validSkillName(name) || name === lockedSkill ||
              (root && (includesDirectory(root, folder) || includesDirectory(folder, root)))) {
            throw new Error(`Invalid skill directory for plugin ${id}: ${folder}`);
          }
        }
        pluginFolders.set(id, folders);
      } else pluginFolders.delete(id);
      await refresh().catch(error => console.warn("Could not refresh skills for plugin", id, error));
    }),
    instructions: () => serial(async () => skillInstructions(new Map(active(await refresh()).map(([name, skill]) => [name, skill.meta!])))),
    read: (name: string, file?: string) => serial(async () => {
      const snapshot = await scan();
      const skill = snapshot.skills.get(name);
      if (!skill?.meta || snapshot.disabled.has(name)) return;
      if (file === undefined) return skill.meta.body;
      if (file === mainSkillFile || !file.endsWith(".md") || !skill.tree.files.includes(file) || !visible(skill, file, admin)) return;
      try {
        const path = await skillPath(skill.folder, file);
        if (path) return await readSkillText(path, skillFileLimit);
      } catch (error) { if (!(error instanceof SkillError)) throw error; }
    }),
    list: () => serial(async () => {
      const snapshot = await scan();
      return { dir: "skills", skills: await Promise.all([...snapshot.skills.keys()].map(name => summary(snapshot, name))) };
    }),
    get: (name: string) => serial(async () => {
      validateName(name);
      const snapshot = await scan();
      const info = await summary(snapshot, name);
      return { ...info, content: snapshot.skills.get(name)?.content ?? "" };
    }),
    getFile: (name: string, path: string) => serial(async () => {
      validateName(name);
      if (!validSkillPath(path)) throw new SkillError(400, "Invalid skill file path");
      const skill = (await scan()).skills.get(name);
      if (!skill) throw missing();
      if (!visible(skill, path, admin) || !skill.tree.files.includes(path)) throw new SkillError(404, "Skill file not found");
      const file = await skillPath(skill.folder, path);
      if (!file) throw new SkillError(404, "Skill file not found");
      return { path, content: await readSkillText(file, skillFileLimit) };
    }),
    put: (name: string, content: string) => serial(async () => {
      const snapshot = await edit(name, async (target, { bundled, user }) => {
        if (!user.has(name) && bundled.has(name)) throw new SkillError(409, "Copy the built-in skill first");
        inspectContent(name, content);
        await requireDirectory(target, true);
        const path = join(target, mainSkillFile);
        const stat = await fileStat(path);
        if (stat?.isDirectory()) throw new SkillError(400, "SKILL.md must be a file");
        await writeSkillText(path, content);
      });
      return summary(snapshot, name);
    }),
    putFile: (name: string, path: string, content: string) => serial(async () => {
      if (!validSkillPath(path)) throw new SkillError(400, "Invalid skill file path");
      await edit(name, async (target, snapshot) => {
        const skill = userSkill(snapshot, name);
        if (path === mainSkillFile) inspectContent(name, content);
        if (Buffer.byteLength(content) > skillFileLimit) throw new SkillError(415, "Skill file exceeds 256 KB");
        if (binarySkillText(content)) throw new SkillError(415, "Skill file must be UTF-8 text");
        if (!visible(skill, path, admin)) throw new SkillError(404, "Skill file not found");
        const file = (await skillPath(target, path, true))!;
        const stat = await fileStat(file);
        if (stat && (!stat.isFile() || stat.nlink !== 1n || !skill.tree.files.includes(path))) {
          throw new SkillError(400, "Expected a regular skill file at the exact path");
        }
        await writeSkillText(file, content);
      });
      return { path, content };
    }),
    deleteFile: (name: string, path: string) => serial(async () => {
      if (!validSkillPath(path) || path === mainSkillFile) throw new SkillError(400, "Invalid skill file path for deletion");
      await edit(name, async (target, snapshot) => {
        const skill = userSkill(snapshot, name);
        if (!visible(skill, path, admin) || !skill.tree.files.includes(path)) throw new SkillError(404, "Skill file not found");
        const file = await skillPath(target, path);
        if (!file) throw new SkillError(404, "Skill file not found");
        await rm(file);
      });
    }),
    delete: (name: string) => serial(async () => {
      await edit(name, async (target, snapshot, temp) => {
        userSkill(snapshot, name);
        await rename(target, join(temp, "deleted"));
      });
    }),
    copy: (name: string) => serial(async () => {
      const snapshot = await edit(name, async (target, { bundled, user }, temp) => {
        const skill = bundled.get(name);
        if (!skill) throw missing();
        if (user.has(name)) throw new SkillError(409, "User skill already exists");
        if (!skill.meta) throw new SkillError(400, skill.error!);
        const copy = join(temp, "copy");
        await copySkillTree(skill.folder, copy, skill.tree, path => visible(skill, path, admin));
        await rename(copy, target);
      });
      return summary(snapshot, name);
    }),
    setEnabled: (name: string, enabled: boolean) => serial(async () => {
      validateName(name);
      if (name === lockedSkill) throw new SkillError(400, "alter is locked");
      const snapshot = await scan();
      if (!snapshot.skills.has(name)) throw missing();
      if (enabled) snapshot.disabled.delete(name);
      else snapshot.disabled.add(name);
      settings.patch({ skills: { disabled: [...snapshot.disabled].sort() } });
      return summary(await refresh(), name);
    }),
    history: (name: string) => serial(async () => {
      validateName(name);
      const folder = await historyFolder(name);
      if (!folder && !(await scan()).skills.has(name)) throw missing();
      return { entries: await entries(folder) };
    }),
    version: (name: string, id: string) => serial(async () => {
      const { entry, path } = await version(name, id);
      const content = await readSkillText(join(path, mainSkillFile)).catch(error => {
        if (error instanceof SkillError) return "";
        throw error;
      });
      return { ...entry, content };
    }),
    restore: (name: string, id: string) => serial(async () => {
      writableName(name);
      const old = await version(name, id);
      const snapshot = await edit(name, async (target, current, temp) => {
        const tree = await scanSkill(old.path);
        const skill: Skill = { folder: old.path, tree };
        if (tree.files.includes(mainSkillFile)) {
          try { skill.meta = parseSkill(name, await readSkillText(join(old.path, mainSkillFile))); }
          catch { /* Invalid versions can be restored for repair. */ }
        }
        const restored = join(temp, "restored"), backup = join(temp, "replaced");
        await copySkillTree(old.path, restored, tree, path => admin || visible(skill, path, false));
        if (current.user.has(name)) await rename(target, backup);
        try { await rename(restored, target); }
        catch (error) {
          if (current.user.has(name)) await rename(backup, target);
          throw error;
        }
      });
      return summary(snapshot, name);
    }),
  };
}
