"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { repoApiPath, request } from "@/lib/client";
import type { Member, Role } from "@/lib/types";
import { Avatar, btn, Card, ErrorText, input, RoleBadge, When } from "./ui";

const ROLES: Role[] = ["read", "write", "owner"];

export function MembersManager({
  owner,
  repo,
  members,
  me,
  canManage,
}: {
  owner: string;
  repo: string;
  members: Member[];
  me: string;
  canManage: boolean;
}) {
  const router = useRouter();
  const [username, setUsername] = useState("");
  const [role, setRole] = useState<Role>("read");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const path = `${repoApiPath(owner, repo)}/members`;

  async function run(key: string, fn: () => Promise<unknown>) {
    setBusy(key);
    setError("");
    try {
      await fn();
      router.refresh();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-6 max-w-3xl">
      {canManage && (
        <Card className="space-y-3">
          <h2 className="text-sm font-semibold text-slate-200">Add a member</h2>
          <form
            className="flex flex-col sm:flex-row gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              run("add", async () => {
                await request("POST", path, { username: username.trim(), role });
                setUsername("");
              });
            }}
          >
            <input
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              required
              placeholder="username"
              aria-label="Username"
              className={input}
            />
            <select
              aria-label="Role"
              value={role}
              onChange={(e) => setRole(e.target.value as Role)}
              className="px-3 py-2 text-sm rounded-lg bg-slate-950 border border-slate-700 text-slate-200"
            >
              {ROLES.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
            <button type="submit" disabled={busy === "add"} className={btn.primary}>
              {busy === "add" ? "Adding…" : "Add"}
            </button>
          </form>
          <p className="text-[11px] text-slate-500">
            <b>read</b>: clone and pull · <b>write</b>: also push · <b>owner</b>: also manage members.
          </p>
        </Card>
      )}
      <ErrorText>{error}</ErrorText>
      <Card className="p-0">
        <ul className="divide-y divide-slate-800">
          {members.map((m) => (
            <li key={m.username} className="flex items-center gap-3 px-5 py-3">
              <Avatar name={m.username} size={6} />
              <div className="min-w-0">
                <p className="text-sm font-semibold">
                  {m.username}
                  {m.username === me && <span className="ml-2 text-xs text-slate-500 font-normal">(you)</span>}
                </p>
                <p className="text-[11px] text-slate-500">
                  Added <When iso={m.addedAt} />
                </p>
              </div>
              <div className="ml-auto flex items-center gap-2">
                {canManage ? (
                  <>
                    <select
                      aria-label={`Role of ${m.username}`}
                      value={m.role}
                      disabled={busy !== null}
                      onChange={(e) =>
                        run(`role:${m.username}`, () => request("POST", path, { username: m.username, role: e.target.value }))
                      }
                      className="px-2 py-1 text-xs rounded-lg bg-slate-950 border border-slate-700 text-slate-200"
                    >
                      {ROLES.map((r) => (
                        <option key={r} value={r}>
                          {r}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => {
                        const self = m.username === me;
                        if (!confirm(self ? `Leave ${owner}/${repo}? You will lose access.` : `Remove ${m.username} from ${owner}/${repo}?`)) return;
                        run(`del:${m.username}`, async () => {
                          await request("DELETE", `${path}/${encodeURIComponent(m.username)}`);
                          if (self) window.location.assign("/");
                        });
                      }}
                      className={btn.danger}
                    >
                      {busy === `del:${m.username}` ? "Removing…" : "Remove"}
                    </button>
                  </>
                ) : (
                  <RoleBadge role={m.role} />
                )}
              </div>
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}
