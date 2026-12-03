"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { request } from "@/lib/client";
import type { AccessToken, CreateTokenRequest, CreateTokenReply, Perm, Repo } from "@/lib/types";
import { CopyField } from "./CopyField";
import { btn, Card, Empty, ErrorText, input, RoleBadge } from "./ui";

const EXPIRY: { label: string; value: CreateTokenRequest["expiresInDays"] }[] = [
  { label: "7 days", value: 7 },
  { label: "30 days", value: 30 },
  { label: "90 days", value: 90 },
  { label: "No expiry", value: null },
];

type Choice = Perm | "none";

export function TokensManager({
  tokens,
  repos,
  apiUrl,
  now,
}: {
  tokens: AccessToken[];
  repos: Repo[];
  apiUrl: string;
  now: number;
}) {
  const router = useRouter();
  const [name, setName] = useState("");
  const [expiry, setExpiry] = useState<CreateTokenRequest["expiresInDays"]>(30);
  const [allRepos, setAllRepos] = useState(true);
  const [allPerm, setAllPerm] = useState<Perm>("read");
  const [chosen, setChosen] = useState<Record<string, Choice>>({});
  const [created, setCreated] = useState<CreateTokenReply | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [revoking, setRevoking] = useState<string | null>(null);

  const scopes = allRepos
    ? [{ repo: "*", perm: allPerm }]
    : Object.entries(chosen)
        .filter(([, p]) => p !== "none")
        .map(([repo, perm]) => ({ repo, perm: perm as Perm }));

  async function create(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    if (!scopes.length) return setError("Choose at least one repository.");
    setBusy(true);
    try {
      const res = await request<CreateTokenReply>("POST", "/tokens", {
        name: name.trim(),
        expiresInDays: expiry,
        scopes,
      } satisfies CreateTokenRequest);
      setCreated(res);
      setName("");
      setChosen({});
      router.refresh();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function revoke(t: AccessToken) {
    if (!confirm(`Revoke "${t.name}"? Anything using it will stop working at once.`)) return;
    setRevoking(t.id);
    try {
      await request("DELETE", `/tokens/${encodeURIComponent(t.id)}`);
      if (created?.id === t.id) setCreated(null);
      router.refresh();
    } catch (err) {
      alert((err as Error).message);
    } finally {
      setRevoking(null);
    }
  }

  return (
    <div className="grid grid-cols-1 lg:grid-cols-5 gap-6 items-start">
      <Card className="lg:col-span-2 space-y-4">
        <h2 className="text-sm font-semibold text-slate-200">Create access token</h2>

        {created && (
          <div className="space-y-2 p-3 rounded-xl border border-emerald-500/40 bg-emerald-500/5">
            <p className="text-xs font-semibold text-emerald-300">
              Token “{created.name}” created. Copy it now: it will not be shown again.
            </p>
            <CopyField value={created.token} highlight />
            <p className="text-[11px] text-slate-400">Use it with the CLI:</p>
            <CopyField value={`ovc login ${apiUrl}`} />
            <button type="button" onClick={() => setCreated(null)} className="text-[11px] text-slate-400 hover:text-slate-200">
              I have saved it, hide
            </button>
          </div>
        )}

        <form onSubmit={create} className="space-y-4">
          <label className="block space-y-1">
            <span className="text-xs font-semibold text-slate-300">Name</span>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
              maxLength={64}
              placeholder="e.g. macbook"
              className={input}
            />
          </label>

          <fieldset className="space-y-1">
            <legend className="text-xs font-semibold text-slate-300 mb-1">Expires</legend>
            <div className="grid grid-cols-4 gap-1 bg-slate-950 p-1 rounded-lg border border-slate-800">
              {EXPIRY.map((o) => (
                <button
                  key={o.label}
                  type="button"
                  aria-pressed={expiry === o.value}
                  onClick={() => setExpiry(o.value)}
                  className={`px-2 py-1 rounded text-xs font-medium transition ${
                    expiry === o.value ? "bg-sky-600 text-white" : "text-slate-400 hover:text-slate-200 hover:bg-slate-800"
                  }`}
                >
                  {o.label}
                </button>
              ))}
            </div>
            {expiry === null && <p className="text-[11px] text-amber-400">A token without expiry stays valid until you revoke it.</p>}
          </fieldset>

          <fieldset className="space-y-2">
            <legend className="text-xs font-semibold text-slate-300 mb-1">Repository access</legend>
            <label className="flex items-center gap-2 text-sm">
              <input type="radio" checked={allRepos} onChange={() => setAllRepos(true)} className="accent-sky-500" />
              All my repositories
            </label>
            {allRepos && (
              <div className="pl-6">
                <PermSelect value={allPerm} onChange={(v) => setAllPerm(v as Perm)} allowNone={false} />
              </div>
            )}
            <label className="flex items-center gap-2 text-sm">
              <input type="radio" checked={!allRepos} onChange={() => setAllRepos(false)} className="accent-sky-500" />
              Only selected repositories
            </label>
            {!allRepos && (
              <div className="pl-6 space-y-1.5 max-h-64 overflow-y-auto">
                {repos.length === 0 && <p className="text-xs text-slate-500">You have no repositories yet.</p>}
                {repos.map((r) => {
                  const full = `${r.owner}/${r.name}`;
                  return (
                    <div key={r.id} className="flex items-center justify-between gap-2 text-sm">
                      <span className="truncate font-mono text-xs text-slate-300">{full}</span>
                      <PermSelect
                        value={chosen[full] ?? "none"}
                        onChange={(v) => setChosen((c) => ({ ...c, [full]: v }))}
                        allowNone
                        label={`Access to ${full}`}
                      />
                    </div>
                  );
                })}
              </div>
            )}
            <p className="text-[11px] text-slate-500">
              A token never grants more than your own role on a repository. If you lose access to a repository, the token loses it too.
            </p>
          </fieldset>

          <ErrorText>{error}</ErrorText>
          <button type="submit" disabled={busy} className={`${btn.primary} w-full`}>
            {busy ? "Creating…" : "Create access token"}
          </button>
        </form>
      </Card>

      <Card className="lg:col-span-3 space-y-4">
        <h2 className="text-sm font-semibold text-slate-200 flex items-center gap-2">
          Your tokens <span className="text-xs px-2 py-0.5 rounded bg-slate-800 text-slate-300">{tokens.length}</span>
        </h2>
        {tokens.length === 0 ? (
          <Empty>No access tokens yet. Create one to use the ovc CLI.</Empty>
        ) : (
          <ul className="divide-y divide-slate-800">
            {tokens.map((t) => {
              const expired = t.expiresAt !== null && new Date(t.expiresAt).getTime() < now;
              return (
                <li key={t.id} className="py-3 flex items-start justify-between gap-4">
                  <div className="min-w-0 space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="font-semibold text-sm">{t.name}</span>
                      <code className="text-[11px] font-mono text-slate-500">{t.hint}…</code>
                      {expired && (
                        <span className="px-2 py-0.5 text-[10px] font-bold rounded border bg-rose-500/15 text-rose-300 border-rose-500/40">
                          EXPIRED
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {t.scopes.map((s) => (
                        <span key={s.repo} className="flex items-center gap-1 text-[11px] font-mono text-slate-300 bg-slate-950 border border-slate-800 rounded px-1.5 py-0.5">
                          {s.repo === "*" ? "all repositories" : s.repo}
                          <RoleBadge role={s.perm} />
                        </span>
                      ))}
                    </div>
                    <p className="text-[11px] text-slate-500">
                      Created {day(t.createdAt)} · {t.expiresAt ? `${expired ? "expired" : "expires"} ${day(t.expiresAt)}` : "never expires"} ·{" "}
                      {t.lastUsedAt ? `last used ${day(t.lastUsedAt)}` : "never used"}
                    </p>
                  </div>
                  <button type="button" onClick={() => revoke(t)} disabled={revoking === t.id} className={btn.danger}>
                    {revoking === t.id ? "Revoking…" : "Revoke"}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </Card>
    </div>
  );
}

const day = (iso: string) =>
  new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

function PermSelect({
  value,
  onChange,
  allowNone,
  label = "Permission",
}: {
  value: Choice;
  onChange: (v: Choice) => void;
  allowNone: boolean;
  label?: string;
}) {
  return (
    <select
      aria-label={label}
      value={value}
      onChange={(e) => onChange(e.target.value as Choice)}
      className="px-2 py-1 text-xs rounded-lg bg-slate-950 border border-slate-700 text-slate-200 focus:outline-none focus:border-sky-500"
    >
      {allowNone && <option value="none">No access</option>}
      <option value="read">Read</option>
      <option value="write">Read &amp; write</option>
    </select>
  );
}
