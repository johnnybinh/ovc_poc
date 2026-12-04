// Shared body of the login and signup route handlers.

import { NextResponse, type NextRequest } from "next/server";
import { callApi, clientIp } from "./api";
import { setSessionCookie, crossOrigin } from "./session";
import type { SessionReply } from "./types";

export async function startSession(req: NextRequest, apiPath: "/auth/login" | "/auth/signup", fields: string[]) {
  if (crossOrigin(req)) return NextResponse.json({ error: "Cross-origin request refused" }, { status: 403 });
  let input: Record<string, unknown>;
  try {
    input = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Expected a JSON body" }, { status: 400 });
  }
  const payload = Object.fromEntries(fields.map((f) => [f, typeof input[f] === "string" ? input[f] : ""]));
  const headers = new Headers();
  // Login lockouts are per IP: pass the browser's address on the way the API reads it.
  const ip = clientIp(req.headers);
  if (ip) headers.set("cf-connecting-ip", ip);

  let res: Response;
  try {
    res = await callApi(apiPath, { method: "POST", headers, body: JSON.stringify(payload) });
  } catch {
    return NextResponse.json({ error: "ovc api is unreachable" }, { status: 502 });
  }
  const body = (await res.json().catch(() => ({}))) as Partial<SessionReply> & { error?: string };
  const sid = body.session?.sid;
  if (!res.ok || !sid) {
    return NextResponse.json({ error: body.error ?? `Request failed (${res.status})` }, { status: res.ok ? 502 : res.status });
  }
  // The sid stays on the server side of this response: only the cookie carries it.
  const out = NextResponse.json({ user: body.user }, { status: res.status });
  setSessionCookie(out, sid);
  return out;
}
