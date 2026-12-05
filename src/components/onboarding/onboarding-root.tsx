"use client";

import { Suspense } from "react";
import { useAuthUser } from "@/lib/hooks/use-auth";
import { OnboardingFlow } from "./onboarding-flow";

/** 挂在 root layout，读取登录态后驱动五步引导。 */
export function OnboardingRoot() {
  const { user, isLoading } = useAuthUser();
  if (isLoading) return null;
  return (
    <Suspense fallback={null}>
      <OnboardingFlow loggedIn={Boolean(user)} />
    </Suspense>
  );
}
