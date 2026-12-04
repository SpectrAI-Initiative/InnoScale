import { describe, expect, it } from "vitest";
import { identityStartHref, resolvePostLoginPath } from "./login-flow";

describe("identityStartHref", () => {
  it("starts sign-in at the control plane without parameters", () => {
    expect(identityStartHref(new URLSearchParams(""))).toBe("/api/auth/oidc/start");
  });

  it("carries the in-app destination so the user comes back to it", () => {
    expect(identityStartHref(new URLSearchParams("next=/workspace/ws-1%3Fview%3Dskills"))).toBe(
      "/api/auth/oidc/start?next=%2Fworkspace%2Fws-1%3Fview%3Dskills",
    );
  });

  it("asks the identity provider for the sign-up form on /register", () => {
    expect(identityStartHref(new URLSearchParams("next=/"), "register")).toBe(
      "/api/auth/oidc/start?action=register&next=%2F",
    );
  });
});

describe("resolvePostLoginPath", () => {
  it("falls back to the workspace list", () => {
    expect(resolvePostLoginPath(null, "user")).toBe("/");
    expect(resolvePostLoginPath("", "user")).toBe("/");
  });

  it("keeps a same-origin destination, query included", () => {
    expect(resolvePostLoginPath("/workspace/ws-1?view=agent", "user")).toBe("/workspace/ws-1?view=agent");
  });

  it("refuses destinations that would leave the origin", () => {
    expect(resolvePostLoginPath("https://evil.example/", "user")).toBe("/");
    expect(resolvePostLoginPath("//evil.example/", "user")).toBe("/");
    expect(resolvePostLoginPath("/%2F%2Fevil.example", "user")).toBe("/");
    expect(resolvePostLoginPath("/\\evil.example", "user")).toBe("/");
  });

  it("keeps regular users away from the admin area", () => {
    expect(resolvePostLoginPath("/admin/users", "user")).toBe("/");
    expect(resolvePostLoginPath("/admin/users", "admin")).toBe("/admin/users");
  });
});
