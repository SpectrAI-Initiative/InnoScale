import { expect, it } from "vitest";
import { loopbackFrameAncestors } from "./browser";

it("lets the login card be framed by either loopback host", () => {
  expect(loopbackFrameAncestors("http://127.0.0.1:3000")).toBe(
    "'self' http://127.0.0.1:3000 http://localhost:3000",
  );
});

it("does not widen framing for a public origin", () => {
  expect(loopbackFrameAncestors("https://innoscale.example")).toBe("'self'");
});
