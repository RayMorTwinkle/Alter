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

// One group on a page: a small heading, an optional count and one-line hint, an action on the right, then its content.
export function Section({ title, count, hint, action, children, className = "" }: {
  title?: ReactNode; count?: ReactNode; hint?: string; action?: ReactNode; children?: ReactNode; className?: string;
}) {
  return (
    <section className={`page-group ${className}`}>
      {(title || action) && (
        <div className="group-head">
          <div className="group-title">
            {title && <h2>{title}{count !== undefined && count !== null && <small>{count}</small>}</h2>}
            {hint && <Lead className="group-hint" text={hint} />}
          </div>
          {action && <div className="group-action">{action}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

// Segmented tabs; a badge marks tabs with something waiting on the user.
export function Tabs<T extends string>({ items, value, onChange, label }: {
  items: { id: T; label: string; badge?: number }[]; value: T; onChange: (next: T) => void; label?: string;
}) {
  return (
    <div className="seg tabs" role="tablist" aria-label={label}>
      {items.map(item => (
        <button key={item.id} role="tab" aria-selected={value === item.id} className={value === item.id ? "active" : ""}
          onClick={() => onChange(item.id)}>
          {item.label}{item.badge ? <span className="badge">{item.badge}</span> : null}
        </button>
      ))}
    </div>
  );
}

// The empty state of a list: what would be here, and the one action that fills it.
export function Empty({ title, hint, action }: { title: string; hint?: string; action?: ReactNode }) {
  return (
    <div className={`empty-card${hint || action ? "" : " quiet"}`}>
      <b>{title}</b>
      {hint && <span>{hint}</span>}
      {action}
    </div>
  );
}

// A unified diff as plain text, with added and removed lines marked; headers are dropped.
export function DiffBlock({ diff, label }: { diff: string; label?: string }) {
  const lines = diff.split("\n").filter(line => !line.startsWith("+++") && !line.startsWith("---") && !line.startsWith("Index:") && !/^=+$/.test(line));
  return (
    <pre className="diff-block" aria-label={label}>
      {lines.map((line, i) => (
        <span key={i} className={line.startsWith("@@") ? "hunk" : line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : undefined}>{line || " "}{"\n"}</span>
      ))}
    </pre>
  );
}
