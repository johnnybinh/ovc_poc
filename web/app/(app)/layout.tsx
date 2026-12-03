import Link from "next/link";
import { Logo } from "@/components/Logo";
import { Avatar } from "@/components/ui";
import { api } from "@/lib/api";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const me = await api.me();
  return (
    <div className="min-h-screen">
      <header className="border-b border-slate-800 bg-slate-950/80 backdrop-blur sticky top-0 z-10">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 h-14 flex items-center justify-between gap-4">
          <div className="flex items-center gap-6">
            <Logo />
            <nav className="hidden sm:flex items-center gap-4 text-sm text-slate-400">
              <Link href="/" className="hover:text-slate-100">
                Repositories
              </Link>
              <Link href="/settings/tokens" className="hover:text-slate-100">
                Access tokens
              </Link>
            </nav>
          </div>
          <div className="flex items-center gap-3">
            <Link href="/new" className="text-sm text-slate-300 hover:text-white px-2 py-1 rounded-lg hover:bg-slate-800">
              + New
            </Link>
            <span className="flex items-center gap-2 text-sm text-slate-300" title={me.email}>
              <Avatar name={me.username} size={6} />
              <span className="hidden sm:inline">{me.username}</span>
            </span>
            <form action="/api/auth/logout" method="post">
              <button type="submit" className="text-xs text-slate-400 hover:text-slate-100 px-2 py-1 rounded-lg hover:bg-slate-800">
                Sign out
              </button>
            </form>
          </div>
        </div>
      </header>
      <main className="max-w-6xl mx-auto px-4 sm:px-6 py-6">{children}</main>
    </div>
  );
}
