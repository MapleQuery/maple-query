"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { notebooks } from "@/lib/storage";
import { uuid } from "@/lib/utils";
import { PageLoader } from "@/components/ui/maple-loader";

export default function NotebookIndexPage() {
  const router = useRouter();
  React.useEffect(() => {
    const list = notebooks.list();
    router.replace(list[0] ? `/notebook/${list[0].id}` : `/notebook/${uuid()}?new=1`);
  }, [router]);

  return <PageLoader />;
}
