import { afterEach, describe, expect, it, vi } from "vitest";
import { beginReauthentication, markReauthentication, takeReauthenticationMark } from "./reauth";

afterEach(() => {
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

describe("the sign-in trip back", () => {
  it("sends the browser to the login entry with the way back, and leaves the mark that is answered on return", () => {
    // jsdom cannot navigate; record where the shell was about to send the browser instead.
    const replace = vi.fn();
    vi.stubGlobal("location", { ...window.location, replace });

    beginReauthentication("/workspace/ws-1?view=agent&session=ses-1");

    expect(replace).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledWith("/login?next=%2Fworkspace%2Fws-1%3Fview%3Dagent%26session%3Dses-1");
    expect(takeReauthenticationMark()).toBe(true);
  });

  it("answers the mark once per trip", () => {
    expect(takeReauthenticationMark()).toBe(false);
    markReauthentication();
    expect(takeReauthenticationMark()).toBe(true);
    expect(takeReauthenticationMark()).toBe(false);
  });
});
