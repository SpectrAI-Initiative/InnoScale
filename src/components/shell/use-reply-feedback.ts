"use client";

import { useRef, useState } from "react";
import useSWR from "swr";
import { toast } from "sonner";
import { useAuthUser } from "@/lib/hooks/use-auth";
import type { FeedbackTarget, ReplyFeedback, ReplyVote } from "@/lib/reply-feedback";

type FeedbackMap = Record<string, ReplyFeedback>;

export function useReplyFeedback(target?: FeedbackTarget, persistReply?: () => Promise<void>) {
  const { user, isAuthDisabled } = useAuthUser();
  const url = target && "/api/reply-feedback?" + new URLSearchParams({
    source: target.source, workspaceId: target.workspaceId, sessionId: target.sessionId,
  });
  const { data, mutate, error } = useSWR(
    url && user && !isAuthDisabled ? [url, user.id] as const : null,
    async ([endpoint]): Promise<FeedbackMap> => {
      const response = await fetch(endpoint);
      if (!response.ok) throw new Error("Feedback unavailable");
      return (await response.json()).feedback;
    },
  );
  const current = target && data && Object.hasOwn(data, target.replyId) ? data[target.replyId] : undefined;
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);

  async function save(vote: ReplyVote | null, reason: ReplyFeedback["reason"] = null) {
    if (!url || !target || !user || isAuthDisabled || inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    const send = () => fetch(url, {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ replyId: target.replyId, vote, reason }),
    });
    try {
      let response = await send();
      if (response.status === 404 && persistReply) {
        await persistReply();
        response = await send();
      }
      if (!response.ok) throw new Error("Feedback was not saved");
      const { feedback } = await response.json() as { feedback: ReplyFeedback | null };
      await mutate((previous = {}) => {
        const next = { ...previous };
        if (feedback) next[target.replyId] = feedback;
        else delete next[target.replyId];
        return next;
      }, { revalidate: false });
      if (feedback) toast.success("已记录反馈");
    } catch {
      toast.error("反馈保存失败，请重试");
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }

  return { current, saving, enabled: Boolean(url && user && !isAuthDisabled), loading: !data && !error, save };
}
