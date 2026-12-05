import { Suspense } from "react";
import { AccountEntry } from "@/components/auth/account-entry";

export default function RegisterPage() {
  return (
    <Suspense fallback={null}>
      <AccountEntry action="register" />
    </Suspense>
  );
}
