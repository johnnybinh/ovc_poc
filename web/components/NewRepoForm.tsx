"use client";

import { useState } from "react";
import { request } from "@/lib/client";
import type { Repo } from "@/lib/types";
import { btn, Card, ErrorText, input } from "./ui";

export function NewRepoForm({ owner }: { owner: string }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError("");
    const f = new FormData(e.currentTarget);
    try {
      const repo = await request<Repo>("POST", "/repos", { name: String(f.get("name") ?? "").trim() });
      window.location.assign(`/${repo.owner}/${repo.name}`);
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <Card>
      <form onSubmit={submit} className="space-y-4">
        <div className="flex items-end gap-2">
          <div className="space-y-1">
            <span className="text-xs font-semibold text-slate-300">Owner</span>
            <div className="px-3 py-2 text-sm rounded-lg bg-slate-800 border border-slate-700 text-slate-300">{owner}</div>
          </div>
          <span className="pb-2 text-slate-500">/</span>
          <label className="flex-1 space-y-1">
            <span className="text-xs font-semibold text-slate-300">Repository name</span>
            <input name="name" required pattern="[A-Za-z0-9][A-Za-z0-9._\-]{0,99}" maxLength={100} autoFocus className={input} placeholder="my-project" />
          </label>
        </div>
        <p className="text-xs text-slate-500">Repositories are private: only members you add can see them.</p>
        <ErrorText>{error}</ErrorText>
        <button type="submit" disabled={busy} className={btn.primary}>
          {busy ? "Creating…" : "Create repository"}
        </button>
      </form>
    </Card>
  );
}
