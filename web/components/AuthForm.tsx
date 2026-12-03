"use client";

import Link from "next/link";
import { useState } from "react";
import { btn, Card, ErrorText, input } from "./ui";

/** Login and signup form. Posts JSON to /api/auth/{login,signup}, which set the session cookie. */
export function AuthForm({ mode, next }: { mode: "login" | "signup"; next: string }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const signup = mode === "signup";

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError("");
    const data = Object.fromEntries(new FormData(e.currentTarget));
    if (signup && data.password !== data.confirm) {
      setError("Passwords do not match");
      setBusy(false);
      return;
    }
    try {
      const res = await fetch(`/api/auth/${mode}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(data),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status})`);
      // Full navigation so every Server Component re-renders with the new cookie.
      window.location.assign(next);
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <Card className="space-y-5">
      <div>
        <h1 className="text-lg font-bold">{signup ? "Create your account" : "Sign in to ovc"}</h1>
        <p className="text-xs text-slate-400 mt-1">
          {signup ? "Then create an access token for the ovc CLI." : "Use your ovc username and password."}
        </p>
      </div>
      <form onSubmit={submit} className="space-y-3">
        <label className="block space-y-1">
          <span className="text-xs font-semibold text-slate-300">{signup ? "Username" : "Username or email"}</span>
          <input
            name="username"
            required
            autoComplete="username"
            autoFocus
            className={input}
            {...(signup && { pattern: "[a-z0-9](?:[a-z0-9\\-]{0,37}[a-z0-9])?", title: "Lowercase letters, digits and '-', 1–39 characters" })}
          />
        </label>
        {signup && (
          <label className="block space-y-1">
            <span className="text-xs font-semibold text-slate-300">Email</span>
            <input name="email" type="email" required autoComplete="email" className={input} />
          </label>
        )}
        <label className="block space-y-1">
          <span className="text-xs font-semibold text-slate-300">Password</span>
          <input
            name="password"
            type="password"
            required
            minLength={signup ? 8 : undefined}
            autoComplete={signup ? "new-password" : "current-password"}
            className={input}
          />
        </label>
        {signup && (
          <label className="block space-y-1">
            <span className="text-xs font-semibold text-slate-300">Confirm password</span>
            <input name="confirm" type="password" required autoComplete="new-password" className={input} />
          </label>
        )}
        <ErrorText>{error}</ErrorText>
        <button type="submit" disabled={busy} className={`${btn.primary} w-full py-2`}>
          {busy ? "Please wait…" : signup ? "Create account" : "Sign in"}
        </button>
      </form>
      <p className="text-xs text-slate-400 text-center">
        {signup ? (
          <>
            Already have an account?{" "}
            <Link href="/login" className="text-sky-400 hover:underline">
              Sign in
            </Link>
          </>
        ) : (
          <>
            New to ovc?{" "}
            <Link href="/signup" className="text-sky-400 hover:underline">
              Create an account
            </Link>
          </>
        )}
      </p>
    </Card>
  );
}
