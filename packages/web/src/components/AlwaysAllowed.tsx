import { useEffect, useState } from "react";
import { api } from "../api.ts";
import { useT } from "../i18n.tsx";
import { Empty, Section, SettingRow } from "./Ui.tsx";

export function AlwaysAllowed() {
  const all = useT();
  const t = all.alwaysAllowed;
  // Capabilities are stored by id; node:<harness> is a coding agent on any computer.
  const capabilityName = (id: string) => id.startsWith("node:")
    ? t.agentTasks(all.nodes.harnessNames[id.slice(5)] ?? id.slice(5))
    : t.names[id] ?? id;
  const [capabilities, setCapabilities] = useState<string[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => { api.alwaysAllowed().then(r => setCapabilities(r.capabilities), () => {}); }, []);
  if (!capabilities) return null;

  async function revoke(capability: string) {
    setError("");
    try { setCapabilities((await api.revokeAlwaysAllowed(capability)).capabilities); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
  }

  return (
    <Section title={t.title} count={capabilities.length || undefined} hint={t.hint}>
      {capabilities.length === 0 ? <Empty title={t.empty} /> : (
        <ul className="list">
          {capabilities.map(capability => (
            <SettingRow key={capability} title={<span title={capability}>{capabilityName(capability)}</span>}>
              <button className="text-btn" onClick={() => void revoke(capability)}>{t.revoke}</button>
            </SettingRow>
          ))}
        </ul>
      )}
      {error && <p className="form-error">{error}</p>}
    </Section>
  );
}
