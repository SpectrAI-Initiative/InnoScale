import { describe, expect, it } from "vitest";
import { SandboxCheckpointError } from "./broker/errors";
import { publicHttpError } from "./public-error";

describe("publicHttpError", () => {
  it("returns a sandbox error's status, message and code", () => {
    const error = new SandboxCheckpointError("The sandbox was kept because its checkpoint failed.");
    expect(publicHttpError(error)).toEqual({
      status: 409,
      body: {
        error: "The sandbox was kept because its checkpoint failed.",
        code: "sandbox_checkpoint_failed",
      },
    });
  });

  it("keeps an unknown 500 generic", () => {
    expect(publicHttpError({ statusCode: 500, message: "secret stack", code: "FST_ERR_SOMETHING" })).toEqual({
      status: 500,
      body: { error: "Internal error" },
    });
  });

  it("passes a caller mistake through", () => {
    expect(publicHttpError({ statusCode: 400, message: "workspaceId is required" })).toEqual({
      status: 400,
      body: { error: "workspaceId is required" },
    });
  });
});
