import { expect, it } from "vitest";
import { retryDelay } from "./event-retry";

it("bounds reconnects to the event feed and stops on revoked access", () => {
  expect(retryDelay(0, 401)).toBeNull();
  expect(retryDelay(0, 403)).toBeNull();
  expect(retryDelay(0, 404)).toBeNull();
  expect(retryDelay(0, 503)).toBeGreaterThanOrEqual(500);
  expect(retryDelay(40, 0)).toBeLessThanOrEqual(11000);
  expect(retryDelay(2, 200)).toBeGreaterThanOrEqual(2000);
});
