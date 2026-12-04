import type { Metadata } from "next";
import { NewRepoForm } from "@/components/NewRepoForm";
import { api } from "@/lib/api";

export const metadata: Metadata = { title: "New repository" };

export default async function NewRepoPage() {
  const me = await api.me();
  return (
    <div className="max-w-xl space-y-6">
      <h1 className="text-2xl font-bold tracking-tight">Create a repository</h1>
      <NewRepoForm owner={me.username} />
    </div>
  );
}
