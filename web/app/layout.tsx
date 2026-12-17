import type { Metadata } from "next";
import { IBM_Plex_Mono, IBM_Plex_Sans, Source_Serif_4 } from "next/font/google";
import "@/styles/globals.css";
import { SiteHeader } from "@/components/layout/site-header";
import { SiteFooter } from "@/components/layout/site-footer";
import { ToastProvider } from "@/components/ui/toast";
import { PostHogProvider } from "@/components/analytics/posthog-provider";

// Three families, one job each (docs/design/visual-language.md):
// serif for headings and reading, sans for UI, mono for figures/labels.
// latin-ext so accented names (Québec, Nunavut place names) set in the
// same face rather than a fallback.
const serif = Source_Serif_4({
  subsets: ["latin", "latin-ext"],
  style: ["normal", "italic"],
  axes: ["opsz"],
  variable: "--font-serif",
  display: "swap",
});

const sans = IBM_Plex_Sans({
  subsets: ["latin", "latin-ext"],
  weight: ["400", "500", "600"],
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
      className={`${serif.variable} ${sans.variable} ${mono.variable}`}
    >
      <body className="min-h-screen bg-canvas font-sans text-body antialiased">
        <div aria-hidden="true" className="site-backdrop" />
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
