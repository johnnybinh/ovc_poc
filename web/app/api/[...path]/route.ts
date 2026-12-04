// Browser → ovc api proxy. The browser only ever holds the HttpOnly `ovc_session` cookie;
// this handler turns it into `Authorization: Session <sid>` (plus X-OVC-Proxy-Secret) and forwards the request to
// ${OVC_API_INTERNAL_URL}/<path>, passing status and body straight back.

import { NextResponse, type NextRequest } from "next/server";
import { callApi, clientIp } from "@/lib/api";
import { SESSION_COOKIE } from "@/lib/config";
import { crossOrigin } from "@/lib/session";

export const dynamic = "force-dynamic";

/** Handled by the dedicated routes in app/api/auth/*, which never return the sid. */
const BLOCKED = new Set(["auth/login", "auth/signup", "auth/logout"]);

/** Response headers worth passing through; everything else (set-cookie included) is dropped. */
const PASS_HEADERS = ["content-type", "content-length", "content-disposition", "etag", "last-modified", "retry-after"];

async function proxy(req: NextRequest, ctx: { params: Promise<{ path: string[] }> }) {
  const { path } = await ctx.params;
  const joined = path.map(encodeURIComponent).join("/");
  if (BLOCKED.has(joined)) return NextResponse.json({ error: "Not found" }, { status: 404 });
  if (crossOrigin(req)) return NextResponse.json({ error: "Cross-origin request refused" }, { status: 403 });

  const headers = new Headers();
  for (const h of ["content-type", "accept", "if-none-match"]) {
    const v = req.headers.get(h);
    if (v) headers.set(h, v);
  }
  const ip = clientIp(req.headers);
  if (ip) headers.set("cf-connecting-ip", ip);

  const hasBody = !["GET", "HEAD"].includes(req.method);
  let upstream: Response;
  try {
    upstream = await callApi(
      `/${joined}${req.nextUrl.search}`,
      { method: req.method, headers, body: hasBody ? await req.arrayBuffer() : undefined },
      req.cookies.get(SESSION_COOKIE)?.value,
    );
  } catch {
    return NextResponse.json({ error: "ovc api is unreachable" }, { status: 502 });
  }

  const out = new Headers();
  for (const h of PASS_HEADERS) {
    const v = upstream.headers.get(h);
    if (v) out.set(h, v);
  }
  out.set("cache-control", "no-store");
  const empty = upstream.status === 204 || upstream.status === 304 || req.method === "HEAD";
  return new NextResponse(empty ? null : upstream.body, { status: upstream.status, headers: out });
}

export { proxy as GET, proxy as POST, proxy as PUT, proxy as PATCH, proxy as DELETE, proxy as HEAD };
