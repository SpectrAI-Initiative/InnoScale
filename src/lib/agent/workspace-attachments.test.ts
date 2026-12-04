import { convertToModelMessages, type UIMessage } from "ai";
import { expect, it } from "vitest";
import { sanitizeStoredMessages } from "./sanitize-agent-messages";
import { readWorkspaceAttachments, withWorkspaceAttachmentContext } from "./workspace-attachments";

const file = ".attachments/12345678-1234-4123-8123-123456789abc/实验 结果.pdf";

it("keeps workspace file links after history serialization with no visible path text", async () => {
  const message: UIMessage = {
    id: "question",
    role: "user",
    parts: [],
    metadata: { workspaceAttachments: [file] },
  };
  const [restored] = sanitizeStoredMessages(JSON.parse(JSON.stringify([message])));
  expect(readWorkspaceAttachments(restored.metadata)).toEqual([file]);
  expect(restored.parts).toEqual([]);

  const [modelMessage] = await convertToModelMessages([withWorkspaceAttachmentContext(restored)]);
  expect(modelMessage.content).toContainEqual(expect.objectContaining({ type: "text", text: expect.stringContaining(file) }));
  expect(restored.parts).toEqual([]);
});

it("ignores duplicate links, absolute paths and traversals", () => {
  expect(readWorkspaceAttachments({
    workspaceAttachments: [file, file, "/etc/hosts", file.replace("实验 结果.pdf", ".."), file + "\n"],
  })).toEqual([file]);
});
