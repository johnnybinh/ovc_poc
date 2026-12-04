"use client";

import { useState } from "react";

/** A read-only monospace value with a Copy button. Newlines in `value` are kept (multi-line commands). */
export function CopyField({ value, highlight = false }: { value: string; highlight?: boolean }) {
  const [copied, setCopied] = useState(false);
  return (
    <div
      className={`flex items-center gap-2 rounded-lg border px-3 py-2 ${
        highlight ? "bg-emerald-950/40 border-emerald-500/40" : "bg-slate-950 border-slate-800"
      }`}
    >
      <code className="flex-1 font-mono text-xs text-slate-200 whitespace-pre-wrap break-all select-all">{value}</code>
      <button
        type="button"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          } catch {}
        }}
        className="shrink-0 px-2 py-1 text-[11px] font-semibold rounded bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-300"
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}
