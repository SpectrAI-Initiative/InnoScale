import { desc } from "drizzle-orm";
import { redirect } from "next/navigation";
import { CompleteRegistration } from "@/components/auth/complete-registration";
import { resolveRoleAwareRedirectPath } from "@/lib/auth/redirect-policy";
import { FirstWorkspaceEntry } from "@/components/shell/first-workspace-entry";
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
  if (params.register === "complete") {
    const next = typeof params.next === "string" ? params.next : "/enter";
    const destination = resolveRoleAwareRedirectPath(next, auth.user.role, "/enter");
    if (!auth.user.name.trim() || auth.user.name === "Researcher") {
      return <CompleteRegistration destination={destination} />;
    }
    redirect(destination);
  }

  const [latest] = await db.select({ id: workspaces.id }).from(workspaces)
    .where(ownedWorkspaceFilter(auth, true)).orderBy(desc(workspaces.lastOpenedAt)).limit(1);
  if (latest) redirect(`/workspace/${encodeURIComponent(latest.id)}`);
  // Admins may have a shared root; do not automatically claim a folder there.
  if (auth.user.role === "admin") redirect("/");
  return <FirstWorkspaceEntry />;
}
