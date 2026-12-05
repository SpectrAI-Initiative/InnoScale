"use client";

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
import { Loader2, Trash2, AlertTriangle } from "lucide-react";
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
    setDeleting(true);
    try {
      const res = await fetch(`/api/deep-research/sessions/${sessionId}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || "删除研究任务失败");
      }
      toast.success("研究任务已删除");
      onOpenChange(false);
      onDeleted();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "删除研究任务失败");
    } finally {
      setDeleting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[420px]">
        <DialogHeader>
          <div className="flex items-center gap-2">
            <div className="h-8 w-8 rounded-full bg-red-100 dark:bg-red-950 flex items-center justify-center shrink-0">
              <AlertTriangle className="h-4 w-4 text-red-600 dark:text-red-400" />
            </div>
            <DialogTitle className="text-base">删除研究任务</DialogTitle>
          </div>
          <DialogDescription className="pt-2 text-sm leading-relaxed">
            确定要删除研究任务{" "}
            <span className="font-medium text-foreground">&ldquo;{sessionTitle}&rdquo;</span> 吗？
          </DialogDescription>
        </DialogHeader>
        <div className="rounded-md bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900 p-3 text-xs text-red-800 dark:text-red-200 leading-relaxed space-y-1">
          <p>此操作将永久删除：</p>
          <ul className="list-disc list-inside space-y-0.5 pl-1">
            <li>所有消息与对话历史</li>
            <li>所有工作流节点与执行记录</li>
            <li>所有研究产物与报告</li>
            <li>所有事件日志</li>
          </ul>
          <p className="font-medium pt-1">此操作无法撤销。</p>
        </div>
        <DialogFooter className="gap-2 sm:gap-0">
          <Button
            variant="ghost"
            onClick={() => onOpenChange(false)}
            disabled={deleting}
            className="text-xs"
          >
            取消
          </Button>
          <Button
            variant="destructive"
            onClick={handleDelete}
            disabled={deleting}
            className="gap-1.5 text-xs"
          >
            {deleting ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                删除中…
              </>
            ) : (
              <>
                <Trash2 className="h-3.5 w-3.5" />
                永久删除
              </>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
