import type { Metadata } from "next";
import { DeleteRepo } from "@/components/DeleteRepo";
import { MembersManager } from "@/components/MembersManager";
import { api } from "@/lib/api";

type Props = { params: Promise<{ owner: string; repo: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { owner, repo } = await params;
  return { title: `Members · ${owner}/${repo}` };
}

export default async function MembersPage({ params }: Props) {
  const { owner, repo: name } = await params;
  const [me, repo, members] = await Promise.all([api.me(), api.repo(owner, name), api.members(owner, name)]);
  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-bold">Members</h2>
        <p className="text-xs text-slate-400 mt-1">
          {repo.role === "owner"
            ? "People who can access this private repository. Owners can add, change and remove members."
            : "People who can access this repository. Only owners can change members."}
        </p>
      </div>
      <MembersManager owner={repo.owner} repo={repo.name} members={members} me={me.username} canManage={repo.role === "owner"} />
      {repo.role === "owner" && <DeleteRepo owner={repo.owner} repo={repo.name} />}
    </div>
  );
}
