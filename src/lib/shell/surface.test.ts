import { describe, expect, it } from "vitest";
import {
  buildWorkspaceHref,
  openPreview,
  parseShellSurface,
  surfaceFromResearchFocus,
} from "./surface";

describe("shell surface", () => {
  it("defaults to the agent view and drops a preview that belongs to another view", () => {
    const surface = parseShellSurface(new URLSearchParams("view=skills&file=/tmp/a.md"));
    expect(surface).toEqual({
      view: "skills",
      researchSessionId: null,
      intake: false,
      previewPath: null,
    });
  });

  it("keeps a file preview only on the agent view", () => {
    const surface = parseShellSurface(new URLSearchParams("file=/work/note.md"));
    expect(surface.view).toBe("agent");
    expect(surface.previewPath).toBe("/work/note.md");
  });

  it("builds a research intake href that keeps the pre-created session id", () => {
    // 点「+」先在左栏建空任务，右侧表单带着它的 id 进入 intake；提交时更新而非重建。
    const href = buildWorkspaceHref("ws-1", {
      view: "research",
      researchSessionId: "draft-1",
      intake: true,
      previewPath: "/work/note.md",
    });
    expect(href).toBe("/workspace/ws-1?view=research&intake=1&research=draft-1");
  });

  it("keeps a session id when the focus moves into intake", () => {
    const next = surfaceFromResearchFocus(
      { view: "research", researchSessionId: null, intake: false, previewPath: null },
      { sessionId: "draft-2", intake: true },
    );
    expect(next.researchSessionId).toBe("draft-2");
    expect(next.intake).toBe(true);
    expect(buildWorkspaceHref("ws-1", next)).toBe(
      "/workspace/ws-1?view=research&intake=1&research=draft-2",
    );
  });

  it("moves the surface onto a research session from a focus event", () => {
    const next = surfaceFromResearchFocus(
      { view: "agent", researchSessionId: null, intake: false, previewPath: "/a.md" },
      { sessionId: "dr-1", intake: false },
    );
    expect(buildWorkspaceHref("ws-1", next)).toBe("/workspace/ws-1?view=research&research=dr-1");
  });

  it("opens a preview by returning to the agent view", () => {
    const next = openPreview(
      { view: "library", researchSessionId: null, intake: false, previewPath: null },
      "/work/out.html",
    );
    expect(next.view).toBe("agent");
    expect(next.previewPath).toBe("/work/out.html");
  });
});
