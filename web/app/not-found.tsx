import Link from "next/link";

export default function NotFound() {
  return (
    <main className="min-h-[60vh] flex flex-col items-center justify-center gap-3 p-6 text-center">
      <p className="text-5xl font-bold text-slate-700">404</p>
      <p className="text-sm text-slate-400">This page does not exist, or you do not have access to it.</p>
      <Link href="/" className="text-sm text-sky-400 hover:underline">
        Back to your repositories
      </Link>
    </main>
  );
}
