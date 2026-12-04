"use client";

import { useState } from "react";
import { repoApiPath, request } from "@/lib/client";
import { btn, Card, ErrorText, input } from "./ui";

/** Owner-only: deletes the repository after the full name is typed back. */
export function DeleteRepo({ owner, repo }: { owner: string; repo: string }) {
  const fullName = `${owner}/${repo}`;
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (typed !== fullName) return;
    setBusy(true);
    setError("");
    try {
      await request("DELETE", repoApiPath(owner, repo));
      window.location.assign("/");
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <Card className="max-w-3xl space-y-3 border-rose-500/30">
      <h2 className="text-sm font-semibold text-rose-300">Danger zone</h2>
      <div className="flex flex-col sm:flex-row sm:items-center gap-3">
        <div className="flex-1">
          <p className="text-sm font-semibold text-slate-200">Delete this repository</p>
          <p className="text-xs text-slate-400">
            Removes all changesets, files and members. This can't be undone.
          </p>
        </div>
        {!open && (
          <button type="button" onClick={() => setOpen(true)} className={btn.danger}>
            Delete repository
          </button>
        )}
      </div>
      {open && (
        <form onSubmit={submit} className="space-y-2">
          <label className="block space-y-1">
            <span className="text-xs text-slate-300">
              Type <b className="font-mono text-slate-100">{fullName}</b> to confirm.
            </span>
            <input
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoFocus
              autoComplete="off"
              aria-label="Repository name to confirm"
              className={input}
            />
          </label>
          <ErrorText>{error}</ErrorText>
          <div className="flex gap-2">
            <button type="submit" disabled={busy || typed !== fullName} className={btn.danger}>
              {busy ? "Deleting…" : "I understand, delete this repository"}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setOpen(false);
                setTyped("");
                setError("");
              }}
              className={btn.secondary}
            >
              Cancel
            </button>
          </div>
        </form>
      )}
    </Card>
  );
}
