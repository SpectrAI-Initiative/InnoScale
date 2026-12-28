import { useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";

interface DeleteSessionDialogProps {
  sessionId: string;
  sessionTitle: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDeleted: () => void;
}

export function DeleteSessionDialog({
  sessionId,
  sessionTitle,
  open,
  onOpenChange,
  onDeleted,
}: DeleteSessionDialogProps) {
  const [deleting, setDeleting] = useState(false);

  const handleDelete = async () => {
    if (deleting) return;
    setDeleting(true);
    try {
      const res = await fetch(`/api/deep-research/sessions/${sessionId}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || "Failed to delete session");
      }
      toast.success("Research session deleted");
      onOpenChange(false);
      onDeleted();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to delete session");
    } finally {
      setDeleting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[440px]">
        <DialogHeader>
          <DialogTitle className="text-base">Delete research session</DialogTitle>
          <DialogDescription className="pt-1 text-sm leading-relaxed">
            Are you sure you want to delete{" "}
            <span className="font-medium text-foreground">&ldquo;{sessionTitle}&rdquo;</span>?
          </DialogDescription>
        </DialogHeader>
        <ul className="space-y-1.5 rounded-lg border bg-muted/40 p-3 text-xs leading-relaxed text-muted-foreground">
          <li className="flex gap-2"><span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-muted-foreground/60" />All messages and conversation history</li>
          <li className="flex gap-2"><span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-muted-foreground/60" />All workflow nodes and execution records</li>
          <li className="flex gap-2"><span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-muted-foreground/60" />All research artifacts and reports</li>
          <li className="flex gap-2"><span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-muted-foreground/60" />All event logs</li>
          <li className="flex gap-2 font-medium"><span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-muted-foreground/60" />This action cannot be undone.</li>
        </ul>
        <DialogFooter className="gap-2 sm:gap-0">
          <Button variant="ghost" onClick={() => onOpenChange(false)} className="text-xs" disabled={deleting}>
            Cancel
          </Button>
          <Button variant="default" data-track-id="session.research.delete" data-track-zone="deep_research" data-track-target-id={sessionId} onClick={() => void handleDelete()} className="text-xs" disabled={deleting}>
            {deleting && <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />}
            {deleting ? "Deleting..." : "Delete"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
