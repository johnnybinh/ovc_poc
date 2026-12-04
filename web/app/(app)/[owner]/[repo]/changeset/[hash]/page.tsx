import type { Metadata } from "next";
import Link from "next/link";
import { FileDiffCard } from "@/components/DiffView";
import { Avatar, btn, Card, Empty, fmtDate, Hash, StatusBadge } from "@/components/ui";
import { api } from "@/lib/api";

type Props = { params: Promise<{ owner: string; repo: string; hash: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { owner, repo, hash } = await params;
  return { title: `${hash.slice(0, 8)} · ${owner}/${repo}` };
}

export default async function ChangesetPage({ params }: Props) {
  const { owner, repo, hash } = await params;
  const { changeset: c, summary, files } = await api.diff(owner, repo, hash);
  const base = `/${owner}/${repo}`;
  const [title, ...body] = c.message.split("\n");
  const sameCommitter = c.committer.email === c.author.email && c.committer.name === c.author.name && c.commitDate === c.authorDate;

  return (
    <div className="space-y-6">
      <Card className="space-y-4">
        <div className="flex flex-col md:flex-row md:items-start justify-between gap-4">
          <div className="flex items-start gap-3 min-w-0">
            <Avatar name={c.author.name} />
            <div className="min-w-0">
              <h2 className="text-base font-bold text-slate-100">{title}</h2>
              {body.join("\n").trim() && <pre className="mt-2 text-xs text-slate-300 whitespace-pre-wrap font-sans">{body.join("\n").trim()}</pre>}
            </div>
          </div>
          <Link href={`${base}/tree/${c.hash}`} className={`${btn.secondary} shrink-0`}>
            Browse files at this changeset
          </Link>
        </div>

        <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-2 text-xs border-t border-slate-800 pt-4">
          <div className="flex gap-2">
            <dt className="text-slate-500 w-20 shrink-0">Changeset</dt>
            <dd className="font-mono text-slate-300 break-all">{c.hash}</dd>
          </div>
          <div className="flex gap-2">
            <dt className="text-slate-500 w-20 shrink-0">Parents</dt>
            <dd className="flex flex-wrap gap-1.5">
              {c.parents.length === 0 ? (
                <span className="text-emerald-400">none (initial changeset)</span>
              ) : (
                c.parents.map((p) => (
                  <Link key={p} href={`${base}/changeset/${p}`} className="hover:opacity-80">
                    <Hash value={p} />
                  </Link>
                ))
              )}
            </dd>
          </div>
          <div className="flex gap-2">
            <dt className="text-slate-500 w-20 shrink-0">Author</dt>
            <dd className="text-slate-300">
              {c.author.name} {c.author.email && <span className="text-slate-500">&lt;{c.author.email}&gt;</span>} · {fmtDate(c.authorDate)}
            </dd>
          </div>
          <div className="flex gap-2">
            <dt className="text-slate-500 w-20 shrink-0">Committer</dt>
            <dd className="text-slate-300">
              {sameCommitter ? (
                <span className="text-slate-500">same as author</span>
              ) : (
                <>
                  {c.committer.name} {c.committer.email && <span className="text-slate-500">&lt;{c.committer.email}&gt;</span>} · {fmtDate(c.commitDate)}
                </>
              )}
            </dd>
          </div>
          <div className="flex gap-2 sm:col-span-2">
            <dt className="text-slate-500 w-20 shrink-0">Tree</dt>
            <dd className="font-mono text-slate-400 break-all">{c.treeHash}</dd>
          </div>
        </dl>
      </Card>

      <div className="flex flex-wrap items-center gap-2">
        <span className="px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-800 text-xs text-slate-300 font-medium">
          {summary.filesCount} file{summary.filesCount === 1 ? "" : "s"} changed
        </span>
        <span className="px-2 py-0.5 rounded text-xs font-bold bg-emerald-500/10 text-emerald-400 border border-emerald-500/30">+{summary.additions}</span>
        <span className="px-2 py-0.5 rounded text-xs font-bold bg-rose-500/10 text-rose-400 border border-rose-500/30">-{summary.deletions}</span>
      </div>

      {files.length === 0 ? (
        <Empty>No files changed in this changeset.</Empty>
      ) : (
        <>
          <Card className="p-3 space-y-2">
            {c.fileChanges ? (
              <>
                <p className="text-[11px] text-slate-500">Recorded in the changeset</p>
                <ul className="text-xs space-y-1">
                  {c.fileChanges.map((fc) => {
                    const i = files.findIndex((f) => f.path === fc.path);
                    return (
                      <li key={`${fc.status}:${fc.path}`} className="flex items-center gap-2">
                        <StatusBadge status={fc.status} />
                        <a href={i >= 0 ? `#file-${i}` : undefined} className="font-mono text-slate-300 hover:text-sky-400 truncate">
                          {fc.status === "R" && fc.oldPath ? `${fc.oldPath} → ${fc.path}` : fc.path}
                        </a>
                        {fc.mode === 0o100755 && <span className="text-[10px] text-slate-500">executable</span>}
                        {i >= 0 && (
                          <span className="ml-auto font-mono text-[11px]">
                            {files[i].additions > 0 && <span className="text-emerald-400">+{files[i].additions} </span>}
                            {files[i].deletions > 0 && <span className="text-rose-400">-{files[i].deletions}</span>}
                          </span>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </>
            ) : (
              <ul className="text-xs space-y-1">
                {files.map((f, i) => (
                  <li key={f.path} className="flex items-center gap-2">
                    <StatusBadge status={f.status} />
                    <a href={`#file-${i}`} className="font-mono text-slate-300 hover:text-sky-400 truncate">
                      {f.path}
                    </a>
                    <span className="ml-auto font-mono text-[11px]">
                      {f.additions > 0 && <span className="text-emerald-400">+{f.additions} </span>}
                      {f.deletions > 0 && <span className="text-rose-400">-{f.deletions}</span>}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
          <div className="space-y-4">
            {files.map((f, i) => (
              <FileDiffCard key={f.path} file={f} id={`file-${i}`} />
            ))}
          </div>
        </>
      )}
    </div>
  );
}
