import { useMemo } from "react";
import { useNavigate } from "react-router";

interface ShellRouter {
  /** Replaces the current entry. Callers passed `{ scroll: false }` to Next. */
  replace: (href: string) => void;
  push: (href: string) => void;
  back: () => void;
}

/**
 * The subset of the Next router the shell used, on top of React Router.
 * The workspace shell addresses surfaces with query parameters, so navigation
 * must not reset scroll position.
 */
export function useShellRouter(): ShellRouter {
  const navigate = useNavigate();
  return useMemo(
    () => ({
      replace: (href) => void navigate(href, { replace: true, preventScrollReset: true }),
      push: (href) => void navigate(href, { preventScrollReset: true }),
      back: () => void navigate(-1),
    }),
    [navigate],
  );
}
