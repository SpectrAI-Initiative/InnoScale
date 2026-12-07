import { useAuthUser } from "@/lib/hooks/use-auth";
import { OnboardingFlow } from "./onboarding-flow";

/** 挂在应用根上，读取登录态后驱动新手引导。 */
export function OnboardingRoot() {
  const { user, isLoading } = useAuthUser();
  if (isLoading) return null;
  return <OnboardingFlow loggedIn={Boolean(user)} />;
}
