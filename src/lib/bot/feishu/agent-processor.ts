/**
 * Feishu agent message processor.
 *
 * The in-process AI SDK + self-built tools path was retired in I7.
 * Interactive Agent traffic now runs in OpenCode sandboxes through the
 * control plane; Feishu no longer drives that loop.
 */

import type { BotAdapter } from "../types";
import type { AgentMode } from "./state";

export interface ProcessAgentMessageOptions {
  adapter: BotAdapter;
  chatId: string;
  userMessage: string;
  workspacePath: string;
  mode?: AgentMode;
}

/**
 * Refuse Feishu tool-agent turns after the legacy Agent loop was removed.
 */
export async function processAgentMessage(
  options: ProcessAgentMessageOptions
): Promise<void> {
  const { adapter, chatId } = options;
  await adapter.sendText(
    chatId,
    "The in-app Agent loop has been removed. Use the InnoScale web workspace with OpenCode instead.",
  );
}
