import { useEffect, useRef, useState } from "react";
import { LoaderCircle, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { apiRequest } from "@/lib/utils";
import { formatBytes } from "@/lib/utils/format-bytes";
import type { StorageRefreshProgress } from "@/lib/storage-refresh";

type RefreshResponse = { success: true; refresh: StorageRefreshProgress | null } | { success: false; error?: string };

const POLL_MS = 2000;

/**
 * Removes the copies of uploads larger than the size limit (#777), through a
 * Refresh sizes run that also removes them. Shows its progress, and what it
 * did once it ends.
 */
export function RemoveLargeCopiesButton({ limitMb, destination }: { limitMb: number; destination: string }) {
  const t = useTranslations("config.mirror.content");
  const tCommon = useTranslations("common");
  const [confirming, setConfirming] = useState(false);
  const [progress, setProgress] = useState<StorageRefreshProgress | null>(null);
  const [starting, setStarting] = useState(false);
  const mounted = useRef(true);
  const running = starting || !!progress?.running;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // While the run goes on, follow it through the storage overview.
  useEffect(() => {
    if (!progress?.running) return;
    const timer = setTimeout(async () => {
      try {
        const response = await apiRequest<RefreshResponse>("/storage");
        if (!mounted.current || !response.success) return;
        const next = response.refresh;
        if (next?.running) {
          setProgress(next);
          return;
        }
        setProgress(null);
        const removal = next?.removal;
        if (!removal) return;
        const message = t("removeCopiesResult", {
          removed: removal.removed,
          size: formatBytes(removal.removedBytes),
          kept: removal.kept,
          failed: removal.failed,
        });
        if (removal.failed > 0) toast.warning(message);
        else toast.success(message);
      } catch {
        if (mounted.current) setProgress((current) => (current ? { ...current } : current));
      }
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [progress, t]);

  const start = async () => {
    setConfirming(false);
    setStarting(true);
    try {
      const response = await apiRequest<RefreshResponse>("/storage/refresh", {
        method: "POST",
        data: { removeCopiesOverLimit: true },
      });
      if (response.success && response.refresh) {
        setProgress(response.refresh);
        toast.info(t("removeCopiesStarted", { limit: response.refresh.removal?.limitMb ?? limitMb }));
      } else {
        toast.error((!response.success && response.error) || t("removeCopiesFailed"));
      }
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : t("removeCopiesFailed"));
    } finally {
      setStarting(false);
    }
  };

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-8"
        disabled={running}
        onClick={() => setConfirming(true)}
      >
        {running ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
        {running && progress
          ? t("removeCopiesRunning", { done: progress.done, total: progress.total })
          : t("removeCopies", { limit: limitMb })}
      </Button>
      <Dialog open={confirming} onOpenChange={setConfirming}>
        <DialogContent className="sm:max-w-[480px]">
          <DialogHeader>
            <DialogTitle>{t("removeCopiesTitle", { limit: limitMb })}</DialogTitle>
            <DialogDescription>{t("removeCopiesDescription", { limit: limitMb, destination })}</DialogDescription>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">{t("removeCopiesKept")}</p>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setConfirming(false)}>
              {tCommon("cancel")}
            </Button>
            <Button type="button" variant="destructive" onClick={() => void start()}>
              {t("removeCopiesConfirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
