import { Logo } from "@/components/Logo";

export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <main className="min-h-screen flex flex-col items-center justify-center p-6 gap-6">
      <Logo />
      <div className="w-full max-w-sm">{children}</div>
    </main>
  );
}
