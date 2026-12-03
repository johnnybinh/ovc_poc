import type { Metadata } from "next";
import Link from "next/link";
import { BranchPicker } from "@/components/BranchPicker";
import { Card, Empty, formatBytes, Hash } from "@/components/ui";
import { api } from "@/lib/api";

type Props = { params: Promise<{ owner: string; repo: string; rev: string; path?: string[] }> };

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
  const log = await api.changesets(p.owner, p.repo, { branch: rev, limit: 50 });
  const isBranch = log.changesets.length > 0;
  if (!isBranch && !/^[0-9a-f]{4,64}$/i.test(rev)) return <Empty>Nothing has been pushed to {rev} yet.</Empty>;
  const changeset = isBranch ? log.head! : rev;
  const node = await api.tree(p.owner, p.repo, rev, path);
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
          <Card className="p-0">
            <ul className="divide-y divide-slate-800 text-sm">
              {segments.length > 0 && (
                <li>
                  <Link href={href(segments.slice(0, -1))} className="flex px-5 py-2.5 text-slate-400 hover:bg-slate-800/40 font-mono">
                    ..
                  </Link>
                </li>
              )}
              {node.entries.map((e) => (
                <li key={e.name}>
                  <Link
                    href={href([...segments, e.name])}
                    className="flex items-center gap-3 px-5 py-2.5 hover:bg-slate-800/40 transition"
                  >
                    <span aria-hidden className={e.type === "tree" ? "text-sky-400" : "text-slate-500"}>
                      {e.type === "tree" ? "▸" : "·"}
                    </span>
                    <span className={`font-mono ${e.type === "tree" ? "text-sky-300 font-semibold" : "text-slate-200"}`}>
                      {e.name}
                      {e.type === "tree" && "/"}
                    </span>
                    <span className="ml-auto flex items-center gap-3 text-xs text-slate-500">
                      {e.size !== undefined && formatBytes(e.size)}
                      <code className="font-mono text-[11px]">{e.hash.slice(0, 8)}</code>
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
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
