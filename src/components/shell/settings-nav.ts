import {
  UserRound,
  SlidersHorizontal,
  PenLine,
  CreditCard,
  BarChart3,
  LifeBuoy,
  type LucideIcon,
} from "lucide-react";

export const SUPPORT_EMAIL =
  process.env.NEXT_PUBLIC_SUPPORT_EMAIL || "support@innoscale.ai";

export type SettingsSection =
  | "account"
  | "general"
  | "style"
  | "subscription"
  | "usage"
  | "support";

/**
 * Single source of truth for the settings tabs, shared by the settings page
 * navigation and the rail account menu so the two never drift apart.
 */
export const SETTINGS_SECTIONS: {
  id: SettingsSection;
  label: string;
  icon: LucideIcon;
}[] = [
  { id: "account", label: "账号与安全", icon: UserRound },
  { id: "general", label: "通用", icon: SlidersHorizontal },
  { id: "style", label: "对话风格", icon: PenLine },
  { id: "subscription", label: "订阅", icon: CreditCard },
  { id: "usage", label: "用量", icon: BarChart3 },
  ...(SUPPORT_EMAIL
    ? [{ id: "support" as const, label: "联系支持", icon: LifeBuoy }]
    : []),
];
