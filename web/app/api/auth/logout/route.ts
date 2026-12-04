// Ends the session on the API (best effort), clears the cookie and sends the browser to /login.
// Works as a plain <form method="post"> so it needs no client JavaScript.

import { NextResponse, type NextRequest } from "next/server";
import { callApi } from "@/lib/api";
import { SESSION_COOKIE } from "@/lib/config";
import { clearSessionCookie, crossOrigin } from "@/lib/session";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  if (crossOrigin(req)) return NextResponse.json({ error: "Cross-origin request refused" }, { status: 403 });
  const sid = req.cookies.get(SESSION_COOKIE)?.value;
  if (sid) await callApi("/auth/logout", { method: "POST" }, sid).catch(() => undefined);
  // Relative Location: behind ingress, req.url carries the pod's own host and scheme.
  const res = new NextResponse(null, { status: 303, headers: { location: "/login" } });
  clearSessionCookie(res);
  return res;
}
