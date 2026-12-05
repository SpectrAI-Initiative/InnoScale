import { desc } from "drizzle-orm";
import { redirect } from "next/navigation";
import { CompleteRegistration } from "@/components/auth/complete-registration";
import { resolveRoleAwareRedirectPath } from "@/lib/auth/redirect-policy";
import { GuestHome } from "@/components/shell/guest-home";
import { getAuthContext } from "@/lib/auth/server";
import { isAuthDisabled } from "@/lib/auth/mode";
import { ownedWorkspaceFilter } from "@/lib/auth/ownership";
import { db } from "@/lib/db";
import { workspaces } from "@/lib/db/schema";

export default async function EnterPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  if (isAuthDisabled()) redirect("/");
  const auth = await getAuthContext();
  if (!auth) redirect("/login?next=%2Fenter");

  const params = await searchParams;
  const completingRegistration = params.register === "complete";
  const next = completingRegistration && typeof params.next === "string" ? params.next : "/enter";
  const destination = resolveRoleAwareRedirectPath(next, auth.user.role, "/enter");
  if (!auth.user.name.trim()) {
    return <>
      <div inert><GuestHome /></div>
      <CompleteRegistration destination={destination === "/enter" ? "/" : destination} />
    </>;
  }
  if (completingRegistration) redirect(destination);

  const [latest] = await db.select({ id: workspaces.id }).from(workspaces)
    .where(ownedWorkspaceFilter(auth, true)).orderBy(desc(workspaces.lastOpenedAt)).limit(1);
  if (latest) redirect(`/workspace/${encodeURIComponent(latest.id)}`);
  // Use the signed-in home setup card so users can choose their first workspace name.
  redirect("/");
}
