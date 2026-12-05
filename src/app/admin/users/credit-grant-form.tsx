"use client";

import { useRef, useState } from "react";
import { ChevronDown, Coins, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export function CreditGrantForm({ userId }: { userId: string }) {
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  const retry = useRef({ payload: "", key: "" });
  return <details className="group mt-2 inline-block max-w-full text-left">
    <summary className="inline-flex cursor-pointer list-none items-center gap-2 rounded-lg border border-border bg-secondary px-3 py-2 text-xs font-medium text-secondary-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
      <Coins className="size-4" aria-hidden />加额度
      <ChevronDown className="size-3.5 transition-transform group-open:rotate-180" aria-hidden />
    </summary>
    <form className="mt-2 w-64 max-w-full space-y-3 rounded-xl border border-border bg-card p-3 text-card-foreground shadow-sm" onSubmit={async event => {
      event.preventDefault();
      const form = event.currentTarget;
      const fields = new FormData(form);
      const payload = JSON.stringify({ userId, credits: Number(fields.get("credits")), reason: String(fields.get("reason")).trim() });
      if (retry.current.payload !== payload) retry.current = { payload, key: crypto.randomUUID() };
      setPending(true);
      setFailed(false);
      setMessage("");
      try {
        const response = await fetch("/api/billing/admin/grants", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...JSON.parse(payload), idempotencyKey: retry.current.key }),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || "加额失败");
        setMessage("已入账，本次入账后余额 " + result.balanceCredits + " credit");
        retry.current = { payload: "", key: "" };
        form.reset();
      } catch (error) { setFailed(true); setMessage(error instanceof Error ? error.message : "加额失败"); }
      finally { setPending(false); }
    }}>
      <fieldset disabled={pending} className="space-y-3">
        <label className="block space-y-1 text-xs font-medium">
          <span>增加额度（Credit）</span>
          <Input name="credits" type="number" step="1" min="1" placeholder="例如 10" required />
        </label>
        <label className="block space-y-1 text-xs font-medium">
          <span>加额原因</span>
          <Input name="reason" placeholder="填写原因，用于记录流水" required />
        </label>
        <Button type="submit" size="sm" className="w-full" disabled={pending}>
          {pending ? <Loader2 className="animate-spin" /> : <Coins />}
          {pending ? "正在入账" : "确认加额"}
        </Button>
      </fieldset>
      {message && <p role="status" className={failed ? "text-xs text-destructive" : "text-xs text-foreground"}>{message}</p>}
    </form>
  </details>;
}
