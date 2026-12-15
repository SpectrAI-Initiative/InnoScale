import type { ReactNode } from "react";
import { ThemeProvider } from "next-themes";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { LocaleProvider } from "@/i18n/locale-provider";
import { TelemetryProvider } from "@/lib/telemetry/provider";

/** Same provider stack the Next root layout mounted: theme, locale, tooltips, toasts. */
export function AppProviders({ children }: { children: ReactNode }) {
  return (
    <TelemetryProvider>
      <LocaleProvider>
        <ThemeProvider attribute="class" defaultTheme="system" enableSystem disableTransitionOnChange>
          <TooltipProvider>
            {children}
            <Toaster />
          </TooltipProvider>
        </ThemeProvider>
      </LocaleProvider>
    </TelemetryProvider>
  );
}
