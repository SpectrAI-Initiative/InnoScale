import { describe, expect, it } from "vitest";
import { conclusionFilesFromToolInputs, conclusionFilesFromToolParts, resolveWorkspacePreviewPath } from "./conclusion-files";

describe("conclusionFilesFromToolInputs", () => {
  it("keeps supported deliverables and skips duplicate or unsupported paths", () => {
    expect(conclusionFilesFromToolInputs([
      { filePath: "/work/report.md" },
      { filePath: "/work/report.md" },
      { filePath: "/work/table.csv" },
      { filePath: "/work/launch.sh" },
      { command: "ls" },
      { filePath: "notes\\summary.html" },
      null,
    ])).toEqual([
      { path: "/work/report.md", name: "report.md" },
      { path: "/work/table.csv", name: "table.csv" },
      { path: "notes\\summary.html", name: "summary.html" },
    ]);
  });
});

it("uses the written file path and skips incomplete or failed generations", () => {
  expect(conclusionFilesFromToolParts([
    { type: "tool-writeFile", state: "output-available", input: { filePath: "report.html" }, output: { path: "/work/report.html", success: true } },
    { type: "tool-writeFile", state: "input-available", input: { filePath: "pending.md" } },
    { type: "tool-writeFile", state: "output-error", input: { filePath: "failed.md" } },
  ])).toEqual([{ path: "/work/report.html", name: "report.html" }]);
  expect(resolveWorkspacePreviewPath("/work", "notes/report.md")).toBe("/work/notes/report.md");
  expect(resolveWorkspacePreviewPath("/work", "/work/report.html")).toBe("/work/report.html");
});
