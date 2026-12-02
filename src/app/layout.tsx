import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "DubSync Studio — Batch Telugu & Hindi Video Dubbing",
  description:
    "Upload one or multiple English-narrated videos, choose Telugu, Hindi, or both languages and a real neural voice, then convert sequentially into perfectly synced dubbed MP4s.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body className="antialiased">{children}</body>
    </html>
  );
}
