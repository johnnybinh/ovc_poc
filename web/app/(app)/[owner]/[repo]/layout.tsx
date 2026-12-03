import Link from "next/link";
import { RepoTabs } from "@/components/RepoTabs";
import { RoleBadge } from "@/components/ui";
import { api } from "@/lib/api";

export default async function RepoLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ owner: string; repo: string }>;
}) {
  const { owner, repo: name } = await params;
  const repo = await api.repo(owner, name);
  const base = `/${repo.owner}/${repo.name}`;
  return (
    <div className="space-y-6">
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4 pb-4 border-b border-slate-800">
        <div>
          <div className="flex items-center gap-3">
            <h1 className="text-2xl font-bold tracking-tight">
              <span className="text-slate-400 font-normal">{repo.owner} / </span>
              <Link href={base} className="hover:underline">
                {repo.name}
              </Link>
            </h1>
            <RoleBadge role={repo.role} />
            <span className="px-2 py-0.5 text-[10px] font-semibold rounded-full bg-slate-800 text-slate-400 border border-slate-700">
              Private
            </span>
          </div>
        </div>
        <RepoTabs base={base} defaultBranch={repo.defaultBranch} />
      </div>
      {children}
    </div>
  );
}
