import { beforeEach, describe, expect, it } from "vitest";
import { clearSessionDraft, readSessionDraft, writeSessionDraft } from "./session-drafts";

describe("session-drafts", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("isolates drafts per scope, workspace, and session and clears on send", () => {
    writeSessionDraft("alice", "ws-1", "ses-a", "draft A");
    writeSessionDraft("alice", "ws-1", "ses-b", "draft B");
    writeSessionDraft("alice", "ws-2", "ses-a", "draft WS2");
    writeSessionDraft("bob", "ws-1", "ses-a", "draft Bob");

    expect(readSessionDraft("alice", "ws-1", "ses-a")).toBe("draft A");
    expect(readSessionDraft("alice", "ws-1", "ses-b")).toBe("draft B");
    expect(readSessionDraft("alice", "ws-2", "ses-a")).toBe("draft WS2");
    expect(readSessionDraft("bob", "ws-1", "ses-a")).toBe("draft Bob");

    clearSessionDraft("alice", "ws-1", "ses-a");
    expect(readSessionDraft("alice", "ws-1", "ses-a")).toBe("");
    expect(readSessionDraft("alice", "ws-1", "ses-b")).toBe("draft B");
  });

  it("evicts oldest drafts beyond the LRU cap", () => {
    for (let i = 0; i < 55; i += 1) {
      writeSessionDraft("alice", "ws-1", `ses-${i}`, `text-${i}`);
    }
    expect(readSessionDraft("alice", "ws-1", "ses-0")).toBe("");
    expect(readSessionDraft("alice", "ws-1", "ses-4")).toBe("");
    expect(readSessionDraft("alice", "ws-1", "ses-5")).toBe("text-5");
    expect(readSessionDraft("alice", "ws-1", "ses-54")).toBe("text-54");
  });
});
