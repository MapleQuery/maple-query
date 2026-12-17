"use client";

import * as React from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ArrowUpRight, Menu, X } from "lucide-react";
import { Wordmark } from "@/components/ui/logo";
import { AccountMenu } from "@/components/auth/account-menu";
import { cn } from "@/lib/utils";

const nav = [
  { href: "/chat", label: "Ask" },
  { href: "/notebook", label: "Notebook" },
  { href: "/politicians", label: "Leaders" },
];

function isActive(pathname: string, href: string) {
  return pathname === href || (href !== "/" && pathname.startsWith(href));
}

/**
 * Masthead. A flag-red rule across the top, the wordmark, small-caps
 * mono navigation, one red call to action. Total height stays 4rem + 1px
 * because the workbench surfaces size themselves to `100vh - 4rem`.
 */
export function SiteHeader() {
  const pathname = usePathname() ?? "/";
  // The menu belongs to the page it was opened on, so navigating closes
  // it without an effect.
  const [openOn, setOpenOn] = React.useState<string | null>(null);
  const open = openOn === pathname;

  return (
    <header className="sticky top-0 z-30 border-b border-rule border-t-[3px] border-t-coral bg-canvas/95 backdrop-blur-sm supports-[backdrop-filter]:bg-canvas/85">
      <div className="mx-auto flex h-[61px] max-w-[1400px] items-center gap-8 px-4 md:px-6 lg:px-8">
        <Link
          href="/"
          className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy focus-visible:ring-offset-4 focus-visible:ring-offset-canvas"
          aria-label="MapleQuery home"
        >
          <Wordmark />
        </Link>

        <nav
          className="hidden h-full items-stretch gap-1 md:flex"
          aria-label="Primary"
        >
          {nav.map((item) => {
            const active = isActive(pathname, item.href);
            return (
              <Link
                key={item.href}
                href={item.href}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "label-caps relative flex items-center px-3 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-navy",
                  active ? "text-ink" : "text-muted hover:text-ink",
                )}
              >
                {item.label}
                {active && (
                  <span className="absolute inset-x-3 bottom-0 h-[2px] bg-ink" />
                )}
              </Link>
            );
          })}
        </nav>

        <div className="ml-auto flex items-center gap-2">
          <AccountMenu />
          <Link
            href="/chat"
            className="label-caps hidden h-9 items-center gap-1.5 bg-coral px-3.5 text-white transition-colors hover:bg-coral-active focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy focus-visible:ring-offset-2 focus-visible:ring-offset-canvas sm:inline-flex"
          >
            Ask a question
            <ArrowUpRight className="h-3.5 w-3.5" />
          </Link>
          <button
            type="button"
            onClick={() => setOpenOn(open ? null : pathname)}
            aria-expanded={open}
            aria-controls="mobile-nav"
            aria-label={open ? "Close menu" : "Open menu"}
            className="grid h-9 w-9 place-items-center border border-ink text-ink md:hidden"
          >
            {open ? <X className="h-4 w-4" /> : <Menu className="h-4 w-4" />}
          </button>
        </div>
      </div>

      {open && (
        <nav
          id="mobile-nav"
          aria-label="Primary"
          className="absolute inset-x-0 top-full border-b border-rule bg-canvas shadow-lg md:hidden"
        >
          <ul className="mx-auto max-w-[1400px] divide-y divide-hairline px-4">
            {nav.map((item, i) => {
              const active = isActive(pathname, item.href);
              return (
                <li key={item.href}>
                  <Link
                    href={item.href}
                    aria-current={active ? "page" : undefined}
                    className="flex items-baseline gap-4 py-3.5"
                  >
                    <span className="folio">0{i + 1}</span>
                    <span
                      className={cn(
                        "font-serif text-xl",
                        active ? "text-ink underline decoration-coral decoration-2 underline-offset-[6px]" : "text-body",
                      )}
                    >
                      {item.label}
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </nav>
      )}
    </header>
  );
}
