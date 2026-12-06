import { Question } from "@phosphor-icons/react";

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
