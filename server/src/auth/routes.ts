import { Auth, clientIp, HttpError, publicUser, type Principal } from "./service.ts";

const json = (body: unknown, status = 200) => Response.json(body, { status });

async function body(req: Request): Promise<Record<string, unknown>> {
  try {
    const b = await req.json();
    if (b && typeof b === "object" && !Array.isArray(b)) return b as Record<string, unknown>;
  } catch {}
  throw new HttpError(400, "expected a JSON object body");
}

export const errorResponse = (e: unknown) =>
  e instanceof HttpError ? json({ error: e.message }, e.status) : json({ error: (e as Error).message }, 400);

/**
 * Account, token and repository-management routes. Returns null for paths it doesn't own.
 *
 *   POST /auth/signup {username,email,password}  POST /auth/login {username,password}
 *   POST /auth/logout   GET /auth/me
 *   GET|POST /tokens    DELETE /tokens/:id
 *   GET|POST /repos     GET|DELETE /repos/:owner/:repo
 *   GET|POST /repos/:owner/:repo/members   DELETE /repos/:owner/:repo/members/:username
 *
 * `purge` removes a deleted repository's stored objects and refs, keyed by its id.
 */
export async function authRoutes(
  auth: Auth,
  req: Request,
  url: URL,
  principal: () => Promise<Principal | null>,
  server?: { requestIP(r: Request): { address: string } | null },
  purge?: (repoId: string) => Promise<void>,
): Promise<Response | null> {
  let parts: string[];
  try {
    parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    return null; // malformed escapes: not one of these routes
  }
  // fixed words stay, names become ":" (by position, so a repo called "members" is still a name)
  const literal = (i: number) => i === 0 || (parts[0] === "auth" && i === 1) || (parts[0] === "repos" && i === 3);
  const route = `${req.method} /${parts.map((p, i) => (literal(i) ? p : ":")).join("/")}`;
  try {
    switch (route) {
      case "POST /auth/signup": {
        const user = await auth.signup(await body(req));
        return json({ user: publicUser(user), session: await auth.startSession(user) }, 201);
      }
      case "POST /auth/login": {
        const { user, session } = await auth.login(await body(req), clientIp(req, server));
        return json({ user: publicUser(user), session });
      }
      case "POST /auth/logout":
        await auth.logout(req);
        return json({ ok: true });
      case "GET /auth/me": {
        const p = await principal();
        if (!p) throw new HttpError(401, "authentication required");
        const token = p.token && { name: p.token.name, expiresAt: p.token.expiresAt };
        return json({ user: publicUser(p.user), via: p.via, token });
      }

      case "GET /tokens":
        return json({ tokens: await auth.listTokens(requireAuth(await principal())) });
      case "POST /tokens":
        return json(await auth.createToken(requireAuth(await principal()), await body(req)), 201);
      case "DELETE /tokens/:":
        await auth.revokeToken(requireAuth(await principal()), parts[1]!);
        return json({ ok: true });

      case "GET /repos":
        return json({ repos: await auth.listRepos(await principal()) });
      case "POST /repos":
        return json(await auth.createRepo(requireAuth(await principal()), await body(req)), 201);
      case "GET /repos/:/:": {
        const { repo, role } = await auth.authorize(await principal(), parts[1]!, parts[2]!, "read");
        return json({ ...auth.describeRepo(repo), role });
      }
      case "DELETE /repos/:/:": {
        const id = await auth.deleteRepo(await principal(), parts[1]!, parts[2]!);
        // the repository is already gone for everyone; a failed purge only leaves unreachable data
        await purge?.(id).catch((e) => console.error(`purging repository ${id} failed:`, e));
        return json({ ok: true });
      }
      case "GET /repos/:/:/members":
        return json({ members: await auth.listMembers(await principal(), parts[1]!, parts[2]!) });
      case "POST /repos/:/:/members":
        return json(await auth.setMember(await principal(), parts[1]!, parts[2]!, await body(req)));
      case "DELETE /repos/:/:/members/:":
        await auth.removeMember(await principal(), parts[1]!, parts[2]!, parts[4]!);
        return json({ ok: true });
    }
  } catch (e) {
    return errorResponse(e);
  }
  return null;
}

function requireAuth(p: Principal | null): Principal {
  if (!p) throw new HttpError(401, "authentication required");
  return p;
}
