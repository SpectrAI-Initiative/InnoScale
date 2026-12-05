import { NextRequest, NextResponse } from "next/server";
import { beforeEach, expect, it, vi } from "vitest";
import { POST } from "./route";

const mocks = vi.hoisted(() => ({ access: vi.fn(), upload: vi.fn() }));
vi.mock("@/lib/auth/ownership", () => ({ requirePathAccess: mocks.access }));
vi.mock("@/lib/files/filesystem", () => ({ uploadFile: mocks.upload }));

function uploadRequest() {
  const body = new FormData();
  body.append("file", new File(["test"], "报告.txt"));
  body.append("targetDir", "/workspace");
  body.append("purpose", "agent-attachment");
  return new NextRequest("http://localhost/api/files/upload", { method: "POST", body });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.access.mockResolvedValue({});
});

it("creates distinct links for attachments with the same filename", async () => {
  const first = await POST(uploadRequest());
  const second = await POST(uploadRequest());
  expect(first.status).toBe(200);
  expect(second.status).toBe(200);
  const a = await first.json();
  const b = await second.json();
  expect(a.attachmentPath).toMatch(/^\.attachments\/[^/]+\/报告\.txt$/);
  expect(a.path).toBe(`/workspace/${a.attachmentPath}`);
  expect(a.path).not.toBe(b.path);
  expect(mocks.upload).toHaveBeenCalledWith(a.path, Buffer.from("test"));
});

it("blocks writes when access to the resolved attachment path is denied", async () => {
  mocks.access.mockResolvedValueOnce({}).mockResolvedValueOnce(NextResponse.json({}, { status: 403 }));
  expect((await POST(uploadRequest())).status).toBe(403);
  expect(mocks.upload).not.toHaveBeenCalled();
});
