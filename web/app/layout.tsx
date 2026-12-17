import type { Metadata } from "next";
import { IBM_Plex_Mono, IBM_Plex_Sans } from "next/font/google";
import "@/styles/globals.css";
import { SiteHeader } from "@/components/layout/site-header";
import { SiteFooter } from "@/components/layout/site-footer";
import { AccountSync } from "@/components/sync/account-sync";
import { ToastProvider } from "@/components/ui/toast";
import { PostHogProvider } from "@/components/analytics/posthog-provider";

// Two families (docs/design/visual-language.md): IBM Plex Sans for
// everything people read (headlines, body, answers, tables, figures) and
// IBM Plex Mono only for buttons and small uppercase UI labels.
// --font-serif is an alias of Plex Sans (styles/globals.css) so the old
// font-serif / font-display classes keep working. latin-ext so accented
// names (Québec, Nunavut place names) set in the same face.
const sans = IBM_Plex_Sans({
  subsets: ["latin", "latin-ext"],
  weight: ["300", "400", "500", "600"],
  style: ["normal", "italic"],
  variable: "--font-sans",
  display: "swap",
});

const mono = IBM_Plex_Mono({
  subsets: ["latin", "latin-ext"],
  weight: ["400", "500"],
  variable: "--font-mono",
  display: "swap",
});

export const metadata: Metadata = {
  title: "MapleQuery · Ask hard questions of Canadian government data",
  description:
    "MapleQuery turns fragmented Canadian open data into a plain-language conversation. Every figure carries a footnote that traces to the original record.",
  metadataBase: new URL("https://maple-query.vercel.app"),
  openGraph: {
    title: "MapleQuery",
    description:
      "Ask hard questions of Canadian government data. Get answers you can cite.",
    type: "website",
    images: ["/brand/maple-leaf.webp"],
  },
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html
      lang="en"
      className={`${sans.variable} ${mono.variable}`}
    >
      <body className="min-h-screen bg-canvas font-sans text-body antialiased">
        <a
          href="#main"
          className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 focus:bg-ink focus:px-3 focus:py-2 focus:text-sm focus:text-white"
        >
          Skip to content
        </a>
        <PostHogProvider>
          <ToastProvider>
            <div className="relative flex min-h-screen flex-col">
              <SiteHeader />
              <AccountSync />
              <div id="main" className="flex-1">
                {children}
              </div>
              <SiteFooter />
            </div>
          </ToastProvider>
        </PostHogProvider>
      </body>
    </html>
  );
}
