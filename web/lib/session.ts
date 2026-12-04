// Cookie and request helpers shared by the route handlers.

import type { NextRequest, NextResponse } from "next/server";
import { cookieSecure, SESSION_COOKIE, SESSION_MAX_AGE } from "./config";

export function setSessionCookie(res: NextResponse, sid: string) {
  res.cookies.set(SESSION_COOKIE, sid, {
    httpOnly: true,
    secure: cookieSecure(),
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_MAX_AGE,
  });
}

export function clearSessionCookie(res: NextResponse) {
  res.cookies.set(SESSION_COOKIE, "", {
    httpOnly: true,
    secure: cookieSecure(),
    sameSite: "lax",
    path: "/",
    maxAge: 0,
  });
}

/**
 * Rejects state-changing requests sent from another site. SameSite=Lax already keeps the
 * cookie off cross-site POSTs; this also covers same-site subdomains.
 */
export function crossOrigin(req: NextRequest): boolean {
  if (req.method === "GET" || req.method === "HEAD") return false;
  const origin = req.headers.get("origin");
  if (!origin) return false;
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host");
  try {
    return new URL(origin).host !== host;
  } catch {
    return true;
  }
}
