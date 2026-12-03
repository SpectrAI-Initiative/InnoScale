import { GuestHome } from "@/components/shell/guest-home";
import { SignedInHome } from "@/components/shell/signed-in-home";
import { getAuthContext } from "@/lib/auth/server";

export default async function HomePage() {
  const auth = await getAuthContext();
  return auth ? <SignedInHome /> : <GuestHome />;
}
