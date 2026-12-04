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
  if (params.oneid === "continue" && typeof params.key === "string") {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (key !== "oneid" && typeof value === "string") query.set(key, value);
    }
    return <GuestHome authHref={`/auth/realms/innoscale/login-actions/action-token?${query}`} />;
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
    const finish = new URLSearchParams({ embedded: "1", next });
    const source = new URLSearchParams({ embedded: "1", next: `/login?${finish}` });
    return <GuestHome authHref={buildIdentityStartHref(action, source, typeof params.email === "string" ? params.email : undefined)} />;
  }
  return <GuestHome />;
}
