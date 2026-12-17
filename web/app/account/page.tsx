import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { AccountPage } from "@/components/account/account-page";
import { authSettings, currentUser } from "@/lib/server/auth";

export const metadata: Metadata = {
  title: "Your account · MapleQuery",
  robots: { index: false },
};
export const dynamic = "force-dynamic";

/** The account page: Export all, privacy note, Delete my account (docs/design/accounts-postgres.md §6). */
export default async function Account() {
  if (!authSettings()) notFound();
  const user = await currentUser();
  if (!user) redirect("/sign-in?next=/account");
  return <AccountPage email={user.email} />;
}
