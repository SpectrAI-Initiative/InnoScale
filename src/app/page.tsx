import { redirect } from "next/navigation";
import { GuestHome } from "@/components/shell/guest-home";
import { SignedInHome } from "@/components/shell/signed-in-home";
import { getAuthContext } from "@/lib/auth/server";
import { buildIdentityStartHref } from "@/lib/auth/oidc/start-url";
import { resolveSafeRedirectPath } from "@/lib/auth/cli-handoff";

export default async function HomePage({
  searchParams,
}: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = await searchParams;
  // Daily gateway may rewrite email action links to /?oneid=continue&key=...
  // Finish those flows as a top-level IdP page, not an app dialog iframe.
  if (params.oneid === "continue" && typeof params.key === "string") {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (key !== "oneid" && typeof value === "string") query.set(key, value);
    }
    redirect(`/auth/realms/innoscale/login-actions/action-token?${query}`);
  }
  const auth = await getAuthContext();
  if (auth) {
    // A recovery email can land on the homepage after OneID finishes.
    if (!auth.user.name.trim()) {
      redirect("/enter?register=complete");
    }
    return <SignedInHome />;
  }
  const action = params.account;
  if (action === "register" || action === "login") {
    const next = resolveSafeRedirectPath(typeof params.next === "string" ? params.next : null, "/enter");
    const source = new URLSearchParams({ next });
    if (typeof params.email === "string") source.set("email", params.email);
    redirect(buildIdentityStartHref(action, source, typeof params.email === "string" ? params.email : undefined));
  }
  return <GuestHome />;
}
