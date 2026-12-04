// GitHub-style file diff, the React version of the old dashboard's loadDiff().

import type { FileDiff } from "@/lib/types";
import { StatusBadge } from "./ui";

export function FileDiffCard({ file, id }: { file: FileDiff; id: string }) {
  let oldNo = 1;
  let newNo = 1;
  return (
    <div id={id} className="rounded-xl border border-slate-800 bg-slate-950 overflow-hidden shadow-lg scroll-mt-4">
      <div className="p-3 bg-slate-900/90 border-b border-slate-800 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span className="font-mono font-bold text-slate-100 text-xs break-all">{file.path}</span>
          <StatusBadge status={file.status} />
        </div>
        <div className="flex items-center gap-2 text-xs font-mono">
          {file.additions > 0 && <span className="text-emerald-400 font-bold">+{file.additions}</span>}
          {file.deletions > 0 && <span className="text-rose-400 font-bold">-{file.deletions}</span>}
        </div>
      </div>

      {file.binary ? (
        <p className="p-4 text-xs text-slate-500 italic">Binary file not shown.</p>
      ) : file.hunks.length === 0 ? (
        <p className="p-4 text-xs text-slate-500 italic">No content changes.</p>
      ) : (
        <div className="overflow-x-auto max-h-[480px]">
          <table className="w-full text-left border-collapse">
            <tbody>
              {file.hunks.map((h, i) => {
                let row = "hover:bg-slate-900/50 text-slate-300";
                let sign = " ";
                let oldCol: number | "" = "";
                let newCol: number | "" = "";
                if (h.type === "add") {
                  row = "bg-emerald-950/40 text-emerald-200 border-l-2 border-emerald-500";
                  sign = "+";
                  newCol = newNo++;
                } else if (h.type === "del") {
                  row = "bg-rose-950/40 text-rose-200 border-l-2 border-rose-500";
                  sign = "-";
                  oldCol = oldNo++;
                } else {
                  oldCol = oldNo++;
                  newCol = newNo++;
                }
                const signCls = h.type === "add" ? "text-emerald-400" : h.type === "del" ? "text-rose-400" : "text-slate-600";
                return (
                  <tr key={i} className={`${row} font-mono text-[12px] leading-5`}>
                    <td className="w-10 text-right pr-2 text-slate-600 select-none py-0.5 border-r border-slate-800/60">{oldCol}</td>
                    <td className="w-10 text-right pr-2 text-slate-600 select-none py-0.5 border-r border-slate-800/60">{newCol}</td>
                    <td className={`w-6 text-center select-none font-bold py-0.5 ${signCls}`}>{sign}</td>
                    <td className="pl-2 whitespace-pre-wrap py-0.5">{h.text || " "}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {file.truncated > 0 && (
            <p className="p-3 text-xs text-slate-500 italic border-t border-slate-800">
              {file.truncated} more line{file.truncated === 1 ? "" : "s"} not shown.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
