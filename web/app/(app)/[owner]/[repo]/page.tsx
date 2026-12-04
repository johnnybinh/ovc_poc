import type { Metadata } from "next";
import Link from "next/link";
import { BranchPicker } from "@/components/BranchPicker";
import { CopyField } from "@/components/CopyField";
import { Avatar, btn, Card, Empty, Hash, When } from "@/components/ui";
import { api } from "@/lib/api";
import { publicApiUrl } from "@/lib/config";

type Props = {
  params: Promise<{ owner: string; repo: string }>;
  searchParams: Promise<{ branch?: string; limit?: string }>;
};

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { owner, repo } = await params;
  return { title: `${owner}/${repo}` };
}

const PAGE = 30;

export default async function RepoHistoryPage({ params, searchParams }: Props) {
  const { owner, repo: name } = await params;
  const { branch: qBranch, limit: qLimit } = await searchParams;
  const repo = await api.repo(owner, name);
  const branch = qBranch || repo.defaultBranch;
  // The API pages by limit only, so "Show more" asks again for a longer list.
  const limit = Math.min(Math.max(Number(qLimit) || PAGE, PAGE), 5000);
  const list = await api.changesets(owner, name, { branch, limit });
  const branchQuery = `branch=${encodeURIComponent(branch)}`;
  const base = `/${repo.owner}/${repo.name}`;
  const apiUrl = publicApiUrl();

  return (
    <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 items-start">
      <section className="lg:col-span-2 space-y-4">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <BranchPicker branches={list.branches} current={branch} base={base} mode="history" />
          </div>
          {list.head && (
            <Link href={`${base}/tree/${encodeURIComponent(branch)}`} className={btn.secondary}>
              Browse files
            </Link>
          )}
        </div>

        {list.changesets.length === 0 ? (
          // nothing on the default branch: the repository is new (lib/api always lists the branch asked for)
          branch === repo.defaultBranch && repo.role !== "read" ? (
            <EmptyRepoSetup apiUrl={apiUrl} owner={repo.owner} name={repo.name} />
          ) : (
            <Empty>Nothing has been pushed to {branch} yet.</Empty>
          )
        ) : (
          <Card className="p-0">
            <ol className="divide-y divide-slate-800">
              {list.changesets.map((c) => {
                const [title, ...rest] = c.message.split("\n");
                const counts = { A: 0, M: 0, D: 0, R: 0 };
                for (const f of c.fileChanges ?? []) counts[f.status]++;
                return (
                  <li key={c.hash}>
                    <Link href={`${base}/changeset/${c.hash}`} className="flex items-start gap-3 px-5 py-4 hover:bg-slate-800/40 transition">
                      <Avatar name={c.author.name} />
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-semibold text-slate-100 truncate">{title}</p>
                        {rest.join("").trim() && <p className="text-xs text-slate-500 truncate">{rest.join(" ").trim()}</p>}
                        <p className="text-xs text-slate-400 mt-1">
                          <span className="text-slate-300">{c.author.name}</span> committed <When iso={c.commitDate} />
                          {c.parents.length > 1 && <span className="ml-2 text-purple-300">merge</span>}
                        </p>
                      </div>
                      <div className="flex flex-col items-end gap-1.5 shrink-0">
                        <Hash value={c.hash} />
                        <span className="flex gap-1.5 text-[10px] font-mono">
                          {counts.A > 0 && <span className="text-emerald-400">+{counts.A}</span>}
                          {counts.M > 0 && <span className="text-amber-400">~{counts.M}</span>}
                          {counts.R > 0 && <span className="text-indigo-300">→{counts.R}</span>}
                          {counts.D > 0 && <span className="text-rose-400">-{counts.D}</span>}
                        </span>
                      </div>
                    </Link>
                  </li>
                );
              })}
            </ol>
          </Card>
        )}

        {list.more && (
          <div className="flex justify-center">
            <Link href={`${base}?${branchQuery}&limit=${limit + PAGE}`} scroll={false} className={btn.secondary}>
              Show more
            </Link>
          </div>
        )}
      </section>

      <Card className="space-y-4">
        <h2 className="text-sm font-semibold text-slate-200">Use with the ovc CLI</h2>
        <ol className="space-y-3 text-xs text-slate-400">
          <li className="space-y-1.5">
            <p>
              1. Create an{" "}
              <Link href="/settings/tokens" className="text-sky-400 hover:underline">
                access token
              </Link>
              , then sign in and paste it:
            </p>
            <CopyField value={`ovc login ${apiUrl}`} />
          </li>
          <li className="space-y-1.5">
            <p>2. Clone this repository{list.head ? "" : " (after the first push)"}:</p>
            <CopyField value={`ovc clone ${apiUrl}/${repo.owner}/${repo.name}`} />
          </li>
          <li className="space-y-1.5">
            <p>3. Commit and push changes:</p>
            <CopyField value={`ovc add . && ovc commit -m "message" && ovc push`} />
          </li>
        </ol>
      </Card>
    </div>
  );
}

/**
 * An empty repository can't be cloned yet (a mount needs a first changeset), so show how to
 * create README.md in a new folder and push it; after that `ovc clone` works.
 */
function EmptyRepoSetup({ apiUrl, owner, name }: { apiUrl: string; owner: string; name: string }) {
  const url = `${apiUrl}/${owner}/${name}`;
  const firstPush = [
    `mkdir ${name} && cd ${name}`,
    `ovc init`,
    `ovc remote add origin ${url}`,
    `echo "# ${name}" > README.md`,
    `ovc add README.md`,
    `ovc commit -m "first commit"`,
    `ovc push`,
  ].join("\n");
  return (
    <Card className="space-y-4">
      <div>
        <h2 className="text-sm font-semibold text-slate-100">This repository is empty</h2>
        <p className="text-xs text-slate-400 mt-1">
          Push a first changeset with a README.md. After that the repository can be cloned.
        </p>
      </div>
      <ol className="space-y-3 text-xs text-slate-400">
        <li className="space-y-1.5">
          <p>
            1. Sign in once with an{" "}
            <Link href="/settings/tokens" className="text-sky-400 hover:underline">
              access token
            </Link>{" "}
            (Read &amp; write):
          </p>
          <CopyField value={`ovc login ${apiUrl}`} />
        </li>
        <li className="space-y-1.5">
          <p>2. Create README.md and push it:</p>
          <CopyField value={firstPush} highlight />
        </li>
        <li className="space-y-1.5">
          <p>3. Reload this page, then clone it anywhere:</p>
          <CopyField value={`ovc clone ${url}`} />
        </li>
      </ol>
    </Card>
  );
}
