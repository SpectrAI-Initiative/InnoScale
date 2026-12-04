import { patchSubject } from "./commands/patchwork.mjs";
import { describe, expect, it } from "vitest";

describe("a patch file's subject", () => {
  it("is read whole, whether git folded it over lines or not", () => {
    const folded = [
      "From 0000000000000000000000000000000000000000 Mon Sep 17 00:00:00 2001",
      "From: innoscale-pin <innoscale-pin@localhost>",
      "Date: Wed, 2 Dec 2026 21:12:05 +0800",
      "Subject: [PATCH 4/9] serve: keep provider credentials out of the API's",
      " listings",
      "",
      "---",
      " packages/server/src/auth.ts | 63 +++-",
    ].join("\n");
    expect(patchSubject(folded)).toBe("serve: keep provider credentials out of the API's listings");
    // Folded more than once; a series of one, which git marks "[PATCH]"; not folded at all.
    expect(patchSubject("Subject: [PATCH] one two\n three\n four\n\nthe body")).toBe("one two three four");
    expect(patchSubject("Subject: [PATCH 1/2] short\n\nthe body")).toBe("short");
    expect(patchSubject("no subject here")).toBe("");
  });
});
