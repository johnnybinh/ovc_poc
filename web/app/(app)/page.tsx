import Link from "next/link";
import { api } from "@/lib/api";
import { btn, Card, Empty, RoleBadge, When } from "@/components/ui";

export default async function HomePage() {
  const [me, repos] = await Promise.all([api.me(), api.repos()]);
  const mine = repos.filter((r) => r.owner === me.username);
  const shared = repos.filter((r) => r.owner !== me.username);

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Repositories</h1>
          <p className="text-xs text-slate-400 mt-1">Repositories you own or are a member of.</p>
        </div>
        <Link href="/new" className={btn.primary}>
          New repository
        </Link>
      </div>
      <RepoSection title="Yours" repos={mine} empty={<>You have no repositories yet. <Link className="text-sky-400 hover:underline" href="/new">Create one</Link>.</>} />
      {shared.length > 0 && <RepoSection title="Shared with you" repos={shared} />}
    </div>
  );
}

function RepoSection({
  title,
  repos,
  empty,
}: {
  title: string;
  repos: Awaited<ReturnType<typeof api.repos>>;
  empty?: React.ReactNode;
}) {
  return (
    <section className="space-y-3">
      <h2 className="text-sm font-semibold text-slate-300 flex items-center gap-2">
        {title}
        <span className="text-xs px-2 py-0.5 rounded bg-slate-800 text-slate-300">{repos.length}</span>
      </h2>
      {repos.length === 0 ? (
        <Empty>{empty}</Empty>
      ) : (
        <Card className="p-0 divide-y divide-slate-800">
          {repos.map((r) => (
            <Link
              key={r.id}
              href={`/${r.owner}/${r.name}`}
              className="flex items-center justify-between gap-4 px-5 py-4 hover:bg-slate-800/40 transition first:rounded-t-2xl last:rounded-b-2xl"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="font-semibold text-sky-400">
                    <span className="text-slate-400 font-normal">{r.owner} / </span>
                    {r.name}
                  </span>
                  <RoleBadge role={r.role} />
                </div>
              </div>
              <span className="text-xs text-slate-500 shrink-0">
                Created <When iso={r.createdAt} />
              </span>
            </Link>
          ))}
        </Card>
      )}
    </section>
  );
}
