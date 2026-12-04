"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

export function RepoTabs({ base, defaultBranch }: { base: string; defaultBranch: string }) {
  const path = usePathname();
  const tabs = [
    { href: base, label: "Changesets", active: path === base || path.startsWith(`${base}/changeset/`) },
    { href: `${base}/tree/${encodeURIComponent(defaultBranch)}`, label: "Files", active: path.startsWith(`${base}/tree/`) },
    { href: `${base}/settings/members`, label: "Settings", active: path.startsWith(`${base}/settings/`) },
  ];
  return (
    <nav className="flex items-center gap-1 bg-slate-950 p-1 rounded-lg border border-slate-800 text-xs w-fit">
      {tabs.map((t) => (
        <Link
          key={t.label}
          href={t.href}
          className={`px-3 py-1.5 rounded font-semibold transition ${
            t.active ? "bg-sky-600 text-white" : "text-slate-400 hover:text-slate-200 hover:bg-slate-800"
          }`}
        >
          {t.label}
        </Link>
      ))}
    </nav>
  );
}
