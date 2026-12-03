// Small presentational pieces, styled after the old dashboard (slate + sky, Tailwind).

import type { ReactNode } from "react";
import type { DiffStatus, FileStatus, Role } from "@/lib/types";

export const btn = {
  primary:
    "inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-sm font-semibold rounded-lg bg-sky-600 hover:bg-sky-500 text-white shadow-lg shadow-sky-600/20 transition disabled:opacity-50 disabled:cursor-not-allowed",
  secondary:
    "inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 transition disabled:opacity-50",
  danger:
    "inline-flex items-center justify-center gap-1.5 px-2.5 py-1 text-xs font-semibold rounded-lg bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/30 text-rose-300 transition disabled:opacity-50",
};

export const input =
  "w-full px-3 py-2 text-sm rounded-lg bg-slate-950 border border-slate-700 text-slate-100 placeholder-slate-500 focus:outline-none focus:border-sky-500";

export function Card({ children, className = "" }: { children: ReactNode; className?: string }) {
  const pad = /(^|\s)p-\d/.test(className) ? "" : "p-5";
  return <div className={`${pad} rounded-2xl bg-slate-900 border border-slate-800 shadow-xl ${className}`}>{children}</div>;
}

const ROLE_COLORS: Record<Role, string> = {
  owner: "bg-purple-500/15 text-purple-300 border-purple-500/40",
  write: "bg-sky-500/15 text-sky-300 border-sky-500/40",
  read: "bg-slate-800 text-slate-300 border-slate-700",
};

export function RoleBadge({ role }: { role: Role }) {
  return <span className={`px-2 py-0.5 text-[10px] font-bold uppercase rounded border ${ROLE_COLORS[role]}`}>{role}</span>;
}

const ADDED = "bg-emerald-500/20 text-emerald-300 border-emerald-500/40";
const MODIFIED = "bg-amber-500/20 text-amber-300 border-amber-500/40";
const DELETED = "bg-rose-500/20 text-rose-300 border-rose-500/40";
const OTHER = "bg-indigo-500/20 text-indigo-300 border-indigo-500/40";

/** Changeset fileChanges use A/M/D/R; the diff endpoint uses words. */
const STATUS: Record<FileStatus | DiffStatus, [string, string]> = {
  A: ["ADDED", ADDED],
  M: ["MODIFIED", MODIFIED],
  D: ["DELETED", DELETED],
  R: ["RENAMED", OTHER],
  ADDED: ["ADDED", ADDED],
  MODIFIED: ["MODIFIED", MODIFIED],
  DELETED: ["DELETED", DELETED],
  TYPE_CHANGED: ["TYPE CHANGED", OTHER],
};

export function StatusBadge({ status }: { status: FileStatus | DiffStatus }) {
  const [label, cls] = STATUS[status];
  return <span className={`px-2 py-0.5 rounded text-[10px] font-bold border ${cls}`}>{label}</span>;
}

export function Avatar({ name, size = 9 }: { name: string; size?: 6 | 9 }) {
  const cls = size === 6 ? "w-6 h-6 text-[10px]" : "w-9 h-9 text-xs";
  return (
    <span
      className={`${cls} shrink-0 rounded-full bg-gradient-to-tr from-sky-500 to-indigo-600 flex items-center justify-center font-bold text-white shadow-md`}
    >
      {(name.trim()[0] ?? "?").toUpperCase()}
    </span>
  );
}

export function Hash({ value, length = 8 }: { value: string; length?: number }) {
  return (
    <code className="font-mono text-[11px] text-sky-400 font-bold bg-slate-950 px-1.5 py-0.5 rounded border border-slate-800">
      {value.slice(0, length)}
    </code>
  );
}

export function fmtDate(iso: string) {
  return new Date(iso).toLocaleString("en-GB", {
    timeZone: "UTC",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }) + " UTC";
}

export function ago(iso: string) {
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  const units: [number, string][] = [
    [31536000, "year"],
    [2592000, "month"],
    [86400, "day"],
    [3600, "hour"],
    [60, "minute"],
  ];
  for (const [secs, unit] of units) {
    const n = Math.floor(Math.abs(s) / secs);
    if (n >= 1) return s >= 0 ? `${n} ${unit}${n > 1 ? "s" : ""} ago` : `in ${n} ${unit}${n > 1 ? "s" : ""}`;
  }
  return "just now";
}

export function When({ iso }: { iso: string }) {
  return (
    <time dateTime={iso} title={fmtDate(iso)}>
      {ago(iso)}
    </time>
  );
}

export function ErrorText({ children }: { children: ReactNode }) {
  if (!children) return null;
  return <p className="text-sm text-rose-400 bg-rose-500/10 border border-rose-500/30 rounded-lg px-3 py-2">{children}</p>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="text-slate-500 italic p-6 border border-dashed border-slate-800 rounded-xl text-sm">{children}</div>;
}

export function formatBytes(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
