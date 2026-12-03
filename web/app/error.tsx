"use client";

export default function ErrorPage({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <main className="min-h-[60vh] flex flex-col items-center justify-center gap-3 p-6 text-center">
      <p className="text-lg font-bold text-rose-400">Something went wrong</p>
      <p className="text-sm text-slate-400 max-w-md">{error.message || "The request to ovc api failed."}</p>
      <button onClick={reset} className="text-sm text-sky-400 hover:underline">
        Try again
      </button>
    </main>
  );
}
