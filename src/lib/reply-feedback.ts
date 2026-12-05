export const REPLY_FEEDBACK_REASONS = {
  inaccurate: "内容不准确",
  incomplete: "回答不完整",
  irrelevant: "没有回答问题",
  other: "其他",
} as const;

export type FeedbackReason = keyof typeof REPLY_FEEDBACK_REASONS;
export type ReplyVote = "up" | "down";
export type ReplyFeedback = { vote: ReplyVote; reason: FeedbackReason | null };
export type FeedbackTarget = {
  source: "agent" | "research";
  workspaceId: string;
  sessionId: string;
  replyId: string;
};
