import { ArrowLeft, ClockCounterClockwise, Copy, FilePlus, Lock, Plus, Trash } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { api, peek } from "../api.ts";
import { useT } from "../i18n.tsx";
import type { SkillDetail, SkillHistoryEntry, SkillSummary } from "../types.ts";
import { Switch } from "./Ui.tsx";

const skillName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const main = "SKILL.md";
const day = (at: number) => new Intl.DateTimeFormat(document.documentElement.lang || "zh-Hans", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(at);

export function SkillsPanel() {
  const t = useT().skills;
  const names = useT().pluginNames;
  const [list, setList] = useState(() => peek<{ dir: string; skills: SkillSummary[] }>("/api/skills") ?? null);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState("");
  const load = () => api.skills().then(setList, err => setError(String(err instanceof Error ? err.message : err)));
  useEffect(() => { void load(); }, []);
  const fail = (err: unknown) => setError(err instanceof Error ? err.message : String(err));

  function create() {
    const name = prompt(t.namePrompt)?.trim();
    if (!name) return;
    if (!skillName.test(name)) return setError(t.badName);
    if (list?.skills.some(skill => skill.name === name && skill.source === "user")) return setError(t.exists);
    api.saveSkill(name, t.template(name)).then(() => { void load(); setOpen(name); }, fail);
  }
  function toggle(skill: SkillSummary, enabled: boolean) {
    setList(current => current && { ...current, skills: current.skills.map(s => s.name === skill.name ? { ...s, enabled } : s) });
    api.toggleSkill(skill.name, enabled).then(() => load(), err => { fail(err); void load(); });
  }

  if (open) return <SkillEditor name={open} onBack={() => { setOpen(null); void load(); }} />;
  return (
    <section className="settings-block">
      <div className="skills-head">
        <div>
          <h3>{t.title}</h3>
          <p className="setting-hint">{t.intro}{list && t.where(list.dir)}</p>
        </div>
        <button className="btn" onClick={create}><Plus /> {t.create}</button>
      </div>
      {error && <p className="form-error" role="alert">{error}</p>}
      {list && !list.skills.length && <p className="empty">{t.empty}</p>}
      {!!list?.skills.length && (
        <ul className="list skills-list">
          {list.skills.map(skill => (
            <li key={skill.name} className={`list-row skill-row ${skill.enabled ? "" : "off"}`}>
              <button className="skill-open" onClick={() => setOpen(skill.name)}>
                <span className="skill-name">{skill.name}</span>
                <span className="skill-desc">{skill.description}</span>
                <span className="row-meta">
                  <span className="chip">{skill.pluginId && skill.source === "builtin" ? t.fromPlugin(names[skill.pluginId] ?? skill.pluginId) : skill.source === "builtin" ? t.builtin : skill.overrides ? t.overrides : t.mine}</span>
                  {skill.error && <span className="chip warn">{t.invalid}</span>}
                  {skill.updatedAt !== null && skill.updatedBy && <span>{(skill.updatedBy === "alter" ? t.byAlter : t.byUser)(day(skill.updatedAt))}</span>}
                </span>
              </button>
              <span className="list-trail">
                {skill.locked ? <span className="skill-lock" title={t.locked} aria-label={t.locked}><Lock /></span>
                  : <Switch checked={skill.enabled} label={t.enable} onChange={on => toggle(skill, on)} />}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function SkillEditor({ name, onBack }: { name: string; onBack: () => void }) {
  const t = useT().skills;
  const names = useT().pluginNames;
  const [skill, setSkill] = useState<SkillDetail | null>(null);
  const [file, setFile] = useState(main);
  const [saved, setSaved] = useState("");
  const [draft, setDraft] = useState("");
  const [status, setStatus] = useState<"" | "saving" | "saved">("");
  const [error, setError] = useState("");
  const [history, setHistory] = useState<SkillHistoryEntry[] | null>(null);
  const [preview, setPreview] = useState<(SkillHistoryEntry & { content: string }) | null>(null);
  const fail = (err: unknown) => { setStatus(""); setError(err instanceof Error ? err.message : String(err)); };
  const editable = skill?.source === "user";
  const dirty = draft !== saved;

  const reload = () => api.skill(name).then(next => { setSkill(next); return next; });
  useEffect(() => { setFile(main); setHistory(null); setPreview(null); reload().catch(fail); }, [name]);
  useEffect(() => {
    if (!skill) return;
    const text = file === main ? Promise.resolve(skill.content) : api.skillFile(name, file).then(f => f.content);
    text.then(content => { setSaved(content); setDraft(content); setStatus(""); setError(""); }, fail);
  }, [skill, file]);

  function leave(next: () => void) { if (!dirty || confirm(t.unsaved + "？")) next(); }
  function save() {
    setStatus("saving");
    (file === main ? api.saveSkill(name, draft) : api.saveSkillFile(name, file, draft))
      .then(() => { setSaved(draft); setStatus("saved"); return reload(); }).catch(fail);
  }
  function copy() { api.copySkill(name).then(() => reload()).catch(fail); }
  function remove() {
    if (!skill || !confirm(skill.overrides ? t.confirmRevert(name) : t.confirmRemove(name))) return;
    api.deleteSkill(name).then(() => { if (skill.overrides) void reload(); else onBack(); }, fail);
  }
  function addFile() {
    const path = prompt(t.filePrompt)?.trim();
    if (!path || path === main) return;
    api.saveSkillFile(name, path, "").then(() => reload().then(() => setFile(path))).catch(fail);
  }
  function deleteFile() {
    if (!confirm(t.confirmDeleteFile(file))) return;
    api.deleteSkillFile(name, file).then(() => { setFile(main); return reload(); }).catch(fail);
  }
  function openHistory() { api.skillHistory(name).then(r => { setHistory(r.entries); setPreview(null); }, fail); }
  function restore() {
    if (!preview || !confirm(t.confirmRestore)) return;
    api.restoreSkill(name, preview.id).then(() => { setHistory(null); setPreview(null); setFile(main); return reload(); }).catch(fail);
  }

  if (!skill) return <section className="settings-block">{error ? <p className="form-error">{error}</p> : null}</section>;
  const files = [main, ...skill.files];
  return (
    <section className="settings-block skill-editor">
      <button className="text-btn skill-back" onClick={() => leave(onBack)}><ArrowLeft /> {t.back}</button>
      <div className="skills-head">
        <div>
          <h3 className="skill-title">{skill.name}
            <span className="chip">{skill.pluginId && skill.source === "builtin" ? t.fromPlugin(names[skill.pluginId] ?? skill.pluginId) : skill.source === "builtin" ? t.builtin : skill.overrides ? t.overrides : t.mine}</span>
          </h3>
          <p className="setting-hint">{skill.description}</p>
        </div>
        <div className="skill-actions">
          {skill.source === "user" && <button className="btn quiet" onClick={() => history ? setHistory(null) : openHistory()}>
            <ClockCounterClockwise /> {history ? t.closeHistory : t.history}</button>}
          {skill.source === "builtin" && !skill.locked && <button className="btn" onClick={copy}><Copy /> {t.copy}</button>}
          {skill.source === "user" && <button className="btn quiet" onClick={remove}><Trash /> {skill.overrides ? t.revert : t.remove}</button>}
        </div>
      </div>
      {error && <p className="form-error" role="alert">{error}</p>}
      {skill.error && <p className="form-error">{skill.error}</p>}
      {!editable && <p className="skill-note">{skill.locked ? t.lockedNote : t.readonly}</p>}

      {history ? (
        <div className="skill-history">
          <div>
          <ul className="list">
            {!history.length && <li className="empty">{t.noHistory}</li>}
            {history.map(entry => (
              <li key={entry.id}>
                <button className={`list-row history-row ${preview?.id === entry.id ? "active" : ""}`}
                  onClick={() => api.skillVersion(name, entry.id).then(setPreview, fail)}>
                  <span>{day(entry.at)}</span><span className="muted">{t.by[entry.by]}</span>
                </button>
              </li>
            ))}
          </ul>
          <p className="setting-hint history-hint">{t.historyHint}</p>
          </div>
          {preview && <div className="skill-preview">
            <textarea className="skill-text" value={preview.content} readOnly spellCheck={false} aria-label={t.history} />
            <div className="form-actions"><button className="btn primary" onClick={restore}>{t.restore}</button></div>
          </div>}
        </div>
      ) : <>
        <div className="skill-files">
          <span className="seg" role="tablist">
            {files.map(f => <button key={f} role="tab" aria-selected={file === f} className={file === f ? "active" : ""}
              onClick={() => { if (f !== file) leave(() => setFile(f)); }}>{f}</button>)}
          </span>
          {editable && <button className="icon-btn quiet" title={t.newFile} aria-label={t.newFile} onClick={addFile}><FilePlus /></button>}
          {editable && file !== main && <button className="icon-btn quiet" title={t.deleteFile} aria-label={t.deleteFile} onClick={deleteFile}><Trash /></button>}
        </div>
        <textarea className="skill-text" value={draft} readOnly={!editable} spellCheck={false} aria-label={file}
          onChange={e => { setDraft(e.target.value); setStatus(""); }}
          onKeyDown={e => { if ((e.metaKey || e.ctrlKey) && e.key === "s" && editable) { e.preventDefault(); if (dirty) save(); } }} />
        {editable && (
          <div className="form-actions">
            <button className="btn primary" disabled={!dirty || status === "saving"} onClick={save}>{status === "saving" ? t.saving : t.save}</button>
            <span className="muted">{dirty ? t.unsaved : status === "saved" ? t.saved : ""}</span>
          </div>
        )}
      </>}
    </section>
  );
}
