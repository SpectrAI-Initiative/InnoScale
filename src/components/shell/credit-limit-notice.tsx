"use client";

import { AlertCircle, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CREDIT_SUPPORT_URL, type readCreditLimitDetails } from "@/lib/billing/client-notice";

export function CreditLimitNotice({ onRetry, details }: {
  onRetry?: () => void;
  details?: ReturnType<typeof readCreditLimitDetails>;
}) {
  return (
    <div role="alert" className="flex items-start gap-2 rounded-lg border border-destructive/25 bg-destructive/5 px-3 py-2 text-xs text-foreground">
      <AlertCircle aria-hidden className="mt-0.5 size-4 shrink-0 text-destructive" />
      <div className="min-w-0 flex flex-wrap items-center gap-x-4 gap-y-2">
        <p>{details
          ? `可用 ${details.available} Credit，此次模型调用需要预占 ${details.required} Credit，未启动该调用。`
          : "可用额度不足，本次未执行。加额后可重试。"}</p>
        <div className="flex flex-wrap items-center gap-2">
          {onRetry && <Button type="button" size="xs" variant="outline" onClick={onRetry}><RotateCcw />重试</Button>}
          {CREDIT_SUPPORT_URL && <a className="underline underline-offset-2" href={CREDIT_SUPPORT_URL}>联系产品团队</a>}
        </div>
      </div>
    </div>
  );
}
