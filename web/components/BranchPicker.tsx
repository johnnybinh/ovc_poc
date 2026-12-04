"use client";

import { useRouter } from "next/navigation";

/**
 * Branch <select> that opens the history or file view of the chosen branch. `branches` comes from
 * GET /api/refs (or, on an older API, the names seen on the loaded changesets).
 */
export function BranchPicker({ branches, current, base, mode }: { branches: string[]; current: string; base: string; mode: "history" | "tree" }) {
  const router = useRouter();
  return (
    <select
      aria-label="Branch"
      value={current}
      onChange={(e) => {
        const b = e.target.value;
        router.push(mode === "history" ? `${base}?branch=${encodeURIComponent(b)}` : `${base}/tree/${encodeURIComponent(b)}`);
      }}
      className="px-2.5 py-1.5 text-xs font-mono rounded-lg bg-slate-950 border border-slate-700 text-slate-200 focus:outline-none focus:border-sky-500"
    >
      {!branches.includes(current) && <option value={current}>{current}</option>}
      {branches.map((b) => (
        <option key={b} value={b}>
          {b}
        </option>
      ))}
    </select>
  );
}
