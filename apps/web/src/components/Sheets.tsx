import { X } from "@phosphor-icons/react";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { api } from "../api.ts";
import { clock, compactNumber, seconds } from "../format.ts";
import { useT } from "../i18n.tsx";
import type { Funnel, Notification, UsageRow } from "../types.ts";
import { LoadOlder } from "./Panels.tsx";

// Inside a PageMode provider a sheet renders as a full page in the main column instead of an overlay.
export const PageMode = createContext(false);

export function Sheet({ title, onClose, headerExtra, children, wide }: {
  title: ReactNode; onClose: () => void; headerExtra?: ReactNode; children: ReactNode; wide?: boolean;
}) {
  const t = useT();
  const page = useContext(PageMode);
  useEffect(() => {
    if (page) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, page]);
  if (page) return (
    <section className="page">
      <header className="page-head"><h1>{title}</h1></header>
      {headerExtra}
      <div className="page-body">{children}</div>
    </section>
  );
  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <aside className={`sheet${wide ? " wide" : ""}`} role="dialog" aria-modal="true" onClick={event => event.stopPropagation()}>
        <header className="sheet-head">
          <h2>{title}</h2>
          <button className="icon-btn ghost" onClick={onClose} aria-label={t.close}><X /></button>
        </header>
        {headerExtra}
        <div className="sheet-body">{children}</div>
      </aside>
    </div>
  );
}

export function NotificationsSheet({ items, onClose, onFeedback, onReply, onOlder }: {
  items: Notification[]; onClose: () => void; onFeedback: (id: string, feedback: "useful" | "useless") => void;
  onReply?: (item: Notification) => void; onOlder?: () => Promise<void>;
}) {
  const t = useT();
  const ordered = [...items].sort((a, b) => b.at - a.at);
  const [funnel, setFunnel] = useState<Funnel | null>(null);
  useEffect(() => { api.funnel().then(setFunnel, () => {}); }, []);
  const total = (key: "triggered" | "pushed" | "read" | "useful" | "acted" | "ignored") => funnel?.days.reduce((sum, day) => sum + (day[key] ?? 0), 0) ?? 0;
  return (
    <Sheet title={t.notifications} onClose={onClose}>
      {funnel && total("triggered") > 0 && (
        <div className="funnel" aria-label={t.funnel}>
          <span className="funnel-label">{t.funnel}</span>
          {(["triggered", "pushed", "read", "useful"] as const).map((key, i) => (
            <span key={key}>{i > 0 && <i>→</i>}{t.funnelSteps[key]} <b>{total(key)}</b></span>
          ))}
          {total("acted") + total("ignored") > 0 && <span>{t.funnelImplicit(total("acted"), total("ignored"))}</span>}
          {funnel.precision !== null && <span className="funnel-precision">{t.precision} <b>{Math.round(funnel.precision * 100)}%</b></span>}
        </div>
      )}
      {ordered.length === 0 && <p className="empty">{t.emptyNotifications}</p>}
      <ul className="rows">
        {ordered.map(item => (
          <li key={item.id} className={`notice ${item.status}`}>
            <div className="row-main">
              <div className="notice-title">{item.title}</div>
              {item.body && <div className="notice-body">{item.body}</div>}
              <div className="row-meta">
                <span className="chip">{t.noticeLevels[item.level]}</span>
                <span>{t.noticeSources[item.source] ?? item.source}</span>
                <time>{clock(item.at)}</time>
                {item.delivery && <span>{t.deliveryUnconfirmed(t.pluginNames[item.delivery.channel] ?? item.delivery.channel)}</span>}
                {onReply && <button className="text-btn notice-reply" onClick={() => onReply(item)}>{t.reply}</button>}
              </div>
              {/* Only the first reply after an inspection asks; older votes stay visible. */}
              {(item.askFeedback || item.feedback) && <div className="notice-feedback">
                {(["useful", "useless"] as const).map(value => (
                  <button key={value} className={`text-btn ${item.feedback === value ? "chosen" : ""}`} aria-pressed={item.feedback === value}
                    onClick={() => onFeedback(item.id, value)}>{t.feedback[value]}</button>
                ))}
              </div>}
            </div>
          </li>
        ))}
      </ul>
      <LoadOlder onLoad={onOlder} />
    </Sheet>
  );
}
