import type { Metadata } from "next";
import Link from "next/link";
import { BranchPicker } from "@/components/BranchPicker";
import { Card, Empty, formatBytes, Hash, When } from "@/components/ui";
import { api, lastChanges } from "@/lib/api";
import type { Changeset } from "@/lib/types";

type Props = { params: Promise<{ owner: string; repo: string; rev: string; path?: string[] }> };

/** Changesets read to fill the "last commit" column; files changed only further back show none. */
const HISTORY = 500;

const dec = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { owner, repo, path } = await params;
  return { title: `${path?.length ? path.map(dec).join("/") + " · " : ""}${owner}/${repo}` };
}

export default async function TreePage({ params }: Props) {
  const p = await params;
  const rev = dec(p.rev);
  const segments = (p.path ?? []).map(dec);
  const path = segments.join("/");
  const repo = await api.repo(p.owner, p.repo);
  const base = `/${repo.owner}/${repo.name}`;
  // `rev` is a branch when the API has history for it; otherwise it should be a changeset hash.
  const log = await api.changesets(p.owner, p.repo, { branch: rev, limit: HISTORY });
  const isBranch = log.changesets.length > 0;
  if (!isBranch && !/^[0-9a-f]{4,64}$/i.test(rev)) return <Empty>Nothing has been pushed to {rev} yet.</Empty>;
  const changeset = isBranch ? log.head! : rev;
  const node = await api.tree(p.owner, p.repo, rev, path);
  // at a changeset hash there is no branch log to read from, so the commit column stays empty
  const last = isBranch && node.type === "tree" ? lastChanges(log.changesets, path, node.entries.map((e) => e.name)) : new Map<string, Changeset>();
  const treeBase = `${base}/tree/${encodeURIComponent(rev)}`;
  const href = (parts: string[]) => [treeBase, ...parts.map(encodeURIComponent)].join("/");

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        {isBranch ? (
          <BranchPicker branches={log.branches} current={rev} base={base} mode="tree" />
        ) : (
          <span className="text-xs text-slate-400">
            at changeset{" "}
            <Link href={`${base}/changeset/${changeset}`}>
              <Hash value={changeset} />
            </Link>
          </span>
        )}
        <nav className="flex flex-wrap items-center gap-1 text-sm font-mono">
          <Link href={treeBase} className="text-sky-400 hover:underline font-semibold">
            {repo.name}
          </Link>
          {segments.map((s, i) => (
            <span key={i} className="flex items-center gap-1">
              <span className="text-slate-600">/</span>
              {i === segments.length - 1 ? (
                <span className="text-slate-100">{s}</span>
              ) : (
                <Link href={href(segments.slice(0, i + 1))} className="text-sky-400 hover:underline">
                  {s}
                </Link>
              )}
            </span>
          ))}
        </nav>
        {isBranch && (
          <span className="ml-auto text-xs text-slate-500">
            latest <Link href={`${base}/changeset/${changeset}`}><Hash value={changeset} /></Link>
          </span>
        )}
      </div>

      {node.type === "tree" ? (
        node.entries.length === 0 ? (
          <Empty>This directory is empty.</Empty>
        ) : (
          <Card className="p-0 overflow-x-auto">
            <table className="w-full text-sm text-left border-collapse">
              <thead className="text-[11px] uppercase tracking-wide text-slate-500 border-b border-slate-800">
                <tr>
                  <th scope="col" className="px-5 py-2.5 font-semibold">File</th>
                  <th scope="col" className="px-5 py-2.5 font-semibold">Last commit</th>
                  <th scope="col" className="hidden sm:table-cell px-5 py-2.5 font-semibold text-right whitespace-nowrap">Updated</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800">
                {segments.length > 0 && (
                  <tr className="hover:bg-slate-800/40">
                    <td colSpan={3} className="p-0">
                      <Link href={href(segments.slice(0, -1))} className="block px-5 py-2.5 text-slate-400 font-mono">
                        ..
                      </Link>
                    </td>
                  </tr>
                )}
                {node.entries.map((e) => {
                  const c = last.get(e.name);
                  return (
                    <tr key={e.name} className="hover:bg-slate-800/40 transition">
                      <td className="p-0 w-1/3">
                        <Link href={href([...segments, e.name])} className="flex items-center gap-3 px-5 py-2.5">
                          <span aria-hidden className={e.type === "tree" ? "text-sky-400" : "text-slate-500"}>
                            {e.type === "tree" ? "▸" : "·"}
                          </span>
                          <span className={`font-mono truncate ${e.type === "tree" ? "text-sky-300 font-semibold" : "text-slate-200"}`}>
                            {e.name}
                            {e.type === "tree" && "/"}
                          </span>
                          {e.size !== undefined && <span className="ml-auto text-xs text-slate-500 whitespace-nowrap">{formatBytes(e.size)}</span>}
                        </Link>
                      </td>
                      <td className="px-5 py-2.5 max-w-0 w-full">
                        {c ? (
                          <Link href={`${base}/changeset/${c.hash}`} className="flex items-center gap-2 min-w-0 text-slate-400 hover:text-slate-200">
                            <Hash value={c.hash} length={7} />
                            <span className="truncate">{c.message.split("\n")[0]}</span>
                          </Link>
                        ) : (
                          <span className="text-xs text-slate-600">—</span>
                        )}
                      </td>
                      <td className="hidden sm:table-cell px-5 py-2.5 text-right text-xs text-slate-500 whitespace-nowrap">
                        {c && <When iso={c.commitDate} />}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </Card>
        )
      ) : (
        <div className="rounded-xl border border-slate-800 bg-slate-950 overflow-hidden shadow-lg">
          <div className="p-3 bg-slate-900/90 border-b border-slate-800 flex items-center justify-between text-xs">
            <span className="font-mono font-bold text-slate-100">{segments[segments.length - 1]}</span>
            <span className="flex items-center gap-3 text-slate-400">
              {node.blob.text !== null && `${node.blob.text.split("\n").length - (node.blob.text.endsWith("\n") ? 1 : 0)} lines · `}
              {formatBytes(node.blob.size)}
              <code className="font-mono text-[11px]">{node.blob.hash.slice(0, 12)}</code>
            </span>
          </div>
          {node.blob.binary || node.blob.text === null ? (
            <p className="p-4 text-xs text-slate-500 italic">
              {node.blob.binary ? "Binary file not shown." : "File too large to show here; clone the repository to read it."}
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <tbody>
                  {node.blob.text
                    .replace(/\n$/, "")
                    .split("\n")
                    .map((line, i) => (
                      <tr key={i} className="font-mono text-[12px] leading-5 hover:bg-slate-900/50 text-slate-300">
                        <td className="w-12 text-right pr-3 text-slate-600 select-none py-0.5 border-r border-slate-800/60 align-top">
                          {i + 1}
                        </td>
                        <td className="pl-3 whitespace-pre py-0.5">{line || " "}</td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
