import Link from "next/link";

export function Logo() {
  return (
    <Link href="/" className="flex items-center gap-2 font-bold tracking-tight text-slate-100">
      <span className="w-7 h-7 rounded-lg bg-sky-600 flex items-center justify-center text-white text-sm shadow-lg shadow-sky-600/30">
        o
      </span>
      ovc
    </Link>
  );
}
