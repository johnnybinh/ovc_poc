import type { Metadata } from "next";
import { TokensManager } from "@/components/TokensManager";
import { api } from "@/lib/api";
import { publicApiUrl } from "@/lib/config";

export const metadata: Metadata = { title: "Access tokens" };

export default async function TokensPage() {
  const [tokens, repos] = await Promise.all([api.tokens(), api.repos()]);
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Access tokens</h1>
        <p className="text-xs text-slate-400 mt-1">
          Tokens let the ovc CLI and daemon reach your repositories. Each one shows its secret once.
        </p>
      </div>
      <TokensManager tokens={tokens} repos={repos} apiUrl={publicApiUrl()} now={Date.now()} />
    </div>
  );
}
