import { Suspense } from "react";
import { AccountEntry } from "@/components/auth/account-entry";

export default function LoginPage() {
  return (
    <Suspense fallback={null}>
      <AccountEntry action="login" />
    </Suspense>
  );
}
