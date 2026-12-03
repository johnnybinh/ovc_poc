import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "ovc", template: "%s · ovc" },
  description: "ovc repositories, changesets and access tokens",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen font-sans">{children}</body>
    </html>
  );
}
