"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Leaf } from "@/components/ui/logo";

/** Full-height workbench surfaces own the viewport; no footer there. */
const WORKBENCH = ["/chat", "/notebook", "/explorer"];

export function SiteFooter() {
  const pathname = usePathname() ?? "/";
  if (WORKBENCH.some((p) => pathname === p || pathname.startsWith(`${p}/`))) {
    return null;
  }

  return (
    <footer className="mt-24 border-t border-ink">
      <div className="mx-auto grid max-w-6xl gap-8 px-4 py-10 md:grid-cols-[1.4fr_1fr_1fr] md:px-6">
        <div>
          <p className="flex items-center gap-2 font-serif text-lg font-semibold text-ink">
            <Leaf className="h-4 w-4 text-coral" />
            MapleQuery
          </p>
          <p className="mt-2 max-w-sm text-sm leading-relaxed text-muted">
            Plain-language answers from Canadian government open data. Every
            figure carries a footnote back to the published record.
          </p>
          <p className="mt-4 max-w-sm text-xs leading-relaxed text-muted">
            An independent project. Not affiliated with or endorsed by the
            Government of Canada or any province or territory.
          </p>
        </div>
        <FooterCol
          title="Use"
          links={[
            ["/chat", "Ask a question"],
            ["/notebook", "Notebook"],
            ["/explorer", "Explorer"],
          ]}
        />
        <FooterCol
          title="Browse"
          links={[
            ["/politicians", "Leaders"],
            ["/datasets", "Datasets"],
          ]}
        />
      </div>
      <div className="border-t border-hairline">
        <p className="label-caps mx-auto max-w-6xl px-4 py-4 text-[10px] text-muted md:px-6">
          Sources: open.canada.ca · Statistics Canada · provincial open data
          portals
        </p>
      </div>
    </footer>
  );
}

function FooterCol({
  title,
  links,
}: {
  title: string;
  links: [string, string][];
}) {
  return (
    <div>
      <p className="label-caps text-muted">{title}</p>
      <ul className="mt-3 space-y-2 text-sm">
        {links.map(([href, label]) => (
          <li key={href}>
            <Link
              href={href}
              className="text-ink underline-offset-4 hover:underline"
            >
              {label}
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
