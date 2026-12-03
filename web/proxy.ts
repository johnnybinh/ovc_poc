// Next.js 16 renamed middleware.ts to proxy.ts (same role). Requests without a session cookie
// go to /login; /login and /signup stay public. Whether the cookie is still valid is checked
// by the API: pages redirect to /login on a 401.

import { NextResponse, type NextRequest } from "next/server";
import { SESSION_COOKIE } from "./lib/config";

const PUBLIC_PAGES = ["/login", "/signup"];
const PUBLIC_API = ["/api/auth/login", "/api/auth/signup", "/api/auth/logout"];

export function proxy(req: NextRequest) {
  const { pathname, search } = req.nextUrl;
  const signedIn = !!req.cookies.get(SESSION_COOKIE)?.value;

  if (PUBLIC_API.includes(pathname)) return NextResponse.next();
  if (PUBLIC_PAGES.includes(pathname)) return NextResponse.next();
  if (signedIn) return NextResponse.next();

  if (pathname.startsWith("/api/")) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  // Proxy redirects must be absolute. Build the URL from the forwarded headers: TLS and the
  // public host end at the ingress, so req.url holds this pod's own address.
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? req.nextUrl.host;
  const proto = req.headers.get("x-forwarded-proto")?.split(",")[0].trim() || req.nextUrl.protocol.replace(":", "");
  const next = pathname === "/" ? "" : `?next=${encodeURIComponent(pathname + search)}`;
  const login = new URL(`${proto}://${host}/login${next}`);
  return NextResponse.redirect(login);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|icon.svg|healthz).*)"],
};
