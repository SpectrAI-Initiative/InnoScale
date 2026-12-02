"use client";

import { useRef, useState } from "react";

export function CreditGrantForm({ userId }: { userId: string }) {
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const retry = useRef({ payload: "", key: "" });
  return <details><summary>加额度</summary>
    <form onSubmit={async event => {
      event.preventDefault();
      const form = event.currentTarget;
      const fields = new FormData(form);
      const payload = JSON.stringify({ userId, credits: Number(fields.get("credits")), reason: String(fields.get("reason")).trim() });
      if (retry.current.payload !== payload) retry.current = { payload, key: crypto.randomUUID() };
      setPending(true);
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
      } catch (error) { setMessage(error instanceof Error ? error.message : "加额失败"); }
      finally { setPending(false); }
    }}>
      <label>增加 credit <input name="credits" type="number" step="1" min="1" required /></label>
      <label>原因 <input name="reason" required /></label>
      <button disabled={pending}>确认加额</button>
      <p role="status">{message}</p>
    </form>
  </details>;
}
