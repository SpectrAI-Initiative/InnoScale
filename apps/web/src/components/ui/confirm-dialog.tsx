import { useEffect, useRef, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

/**
 * A single, consistent replacement for the browser's native confirm()/prompt().
 * Centered by Radix and themed by the app tokens. Every dialog — confirm or
 * prompt, safe or destructive — shares one calm style: a neutral detail box
 * and a blue primary action, so the UI never jumps between red and blue.
 */
export interface ConfirmDialogState {
  open: boolean;
  /** Dialog heading, e.g. "Delete session". */
  title: string;
  /** One clear sentence explaining what happens and that it can't be undone. */
  description: string;
  /** Optional bullet list spelling out exactly what is affected. */
  details?: string[];
  /** Confirm button label (defaults to "确认"). */
  confirmLabel?: string;
  /** Cancel button label (defaults to "取消"). */
  cancelLabel?: string;
  /** Kept for call-site compatibility; visual style is now unified. */
  tone?: "destructive" | "default";
  /** When set, renders a text input pre-filled with this value (prompt mode). */
  inputValue?: string;
  /** Label above the input in prompt mode. */
  inputLabel?: string;
  /** Resolves with the input value, or null when cancelled. */
  onResolve: (value: string | null) => void;
}

export function ConfirmDialog({ state, onClose }: {
  state: ConfirmDialogState | null;
  onClose: () => void;
}) {
  const [value, setValue] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const open = Boolean(state);

  useEffect(() => {
    if (state) setValue(state.inputValue ?? "");
  }, [state]);

  const isPrompt = state?.inputValue !== undefined;

  const resolve = (result: string | null) => {
    state?.onResolve(result);
    onClose();
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) resolve(null); }}>
      <DialogContent className={cn("sm:max-w-[440px]")}>
        <DialogHeader>
          <DialogTitle className="text-base">{state?.title ?? ""}</DialogTitle>
          <DialogDescription className="pt-1 text-sm leading-relaxed">
            {state?.description ?? ""}
          </DialogDescription>
        </DialogHeader>

        {state?.details && state.details.length > 0 && (
          <ul className="space-y-1.5 rounded-lg border bg-muted/40 p-3 text-xs leading-relaxed text-muted-foreground">
            {state.details.map((detail) => (
              <li key={detail} className="flex gap-2">
                <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-muted-foreground/60" />
                <span>{detail}</span>
              </li>
            ))}
          </ul>
        )}

        {isPrompt && (
          <div className="space-y-1.5">
            {state?.inputLabel && (
              <label className="text-xs font-medium text-muted-foreground">{state.inputLabel}</label>
            )}
            <Input
              ref={inputRef}
              value={value}
              autoFocus
              onChange={(event) => setValue(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && value.trim()) resolve(value.trim());
              }}
              placeholder={state?.inputLabel}
            />
          </div>
        )}

        <DialogFooter className="gap-2 sm:gap-0">
          <Button variant="ghost" onClick={() => resolve(null)} className="text-xs">
            {state?.cancelLabel ?? "取消"}
          </Button>
          <Button
            variant="default"
            onClick={() => resolve(isPrompt ? (value.trim() || null) : "confirmed")}
            disabled={isPrompt && !value.trim()}
            className="text-xs"
          >
            {state?.confirmLabel ?? "确认"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Convenience hook for driving a single ConfirmDialog. */
export function useConfirmDialog() {
  const [state, setState] = useState<ConfirmDialogState | null>(null);
  const ask = (config: Omit<ConfirmDialogState, "open" | "onResolve">) =>
    new Promise<string | null>((resolve) => {
      setState({ ...config, open: true, onResolve: resolve });
    });
  return { state, setState, ask, close: () => setState(null) };
}
