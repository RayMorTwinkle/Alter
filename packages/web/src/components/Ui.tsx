import { Question } from "@phosphor-icons/react";
import type { ComponentType, ReactNode } from "react";

// Explanations show their first sentence; the rest waits behind a (?) so pages stay one line tall.
export function Lead({ text, className = "page-lead" }: { text: string; className?: string }) {
  const cut = text.indexOf("。") + 1;
  const rest = cut > 0 ? text.slice(cut).trim() : "";
  return (
    <p className={className}>
      {rest ? text.slice(0, cut) : text}
      {rest && <span className="more-info" tabIndex={0} role="note" aria-label={rest} data-tip={rest}><Question /></span>}
    </p>
  );
}

// A settings line: what it is and one sentence of why on the left, its control on the right.
export function SettingRow({ title, hint, children }: { title: ReactNode; hint?: ReactNode; children?: ReactNode }) {
  return (
    <li className="list-row setting-row">
      <span className="list-main">
        <span className="list-title"><b>{title}</b></span>
        {hint && <span className="setting-hint">{hint}</span>}
      </span>
      {children && <span className="list-trail">{children}</span>}
    </li>
  );
}

export function Switch({ checked, disabled, onChange, label }: { checked: boolean; disabled?: boolean; onChange: (next: boolean) => void; label?: string }) {
  return (
    <label className="switch" title={label}>
      <input type="checkbox" checked={checked} disabled={disabled} aria-label={label} onChange={e => onChange(e.target.checked)} />
      <span aria-hidden />
    </label>
  );
}

// An icon tile carries what the item is; the corner dot carries its state, so the eye can scan either column.
export function ItemIcon({ icon: Icon, state = "on" }: { icon: ComponentType<{ weight?: "regular" | "fill" | "duotone" }>; state?: "on" | "off" | "alert" | "live" }) {
  return <span className={`item-icon ${state}`} aria-hidden><Icon weight="duotone" /><i /></span>;
}
