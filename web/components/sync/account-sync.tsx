"use client";
/**
 * Mounted once in the root layout: starts notebook sync (so a push
 * interrupted by the last page close goes out), offers the first-sign-in
 * import, and shows the storage warning.
 */
import * as React from "react";
import { notebookSync } from "@/lib/notebook-sync-client";
import { ImportOffer } from "./import-offer";
import { StorageNotice } from "./storage-notice";

export function AccountSync() {
  React.useEffect(() => {
    notebookSync();
  }, []);
  return (
    <>
      <StorageNotice />
      <ImportOffer />
    </>
  );
}
