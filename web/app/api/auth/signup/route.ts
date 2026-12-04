import type { NextRequest } from "next/server";
import { startSession } from "@/lib/auth-route";

export const dynamic = "force-dynamic";

export function POST(req: NextRequest) {
  return startSession(req, "/auth/signup", ["username", "email", "password"]);
}
