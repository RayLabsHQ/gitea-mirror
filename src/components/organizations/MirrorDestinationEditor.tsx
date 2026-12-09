import { useState } from "react";
import { useTranslations } from "use-intl";
import { ArrowRight, Edit3, RotateCcw, CheckCircle2, Building2, LoaderCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { resolveDestinationSaveValue } from "@/lib/utils/destination-editor";
import type { OrganizationMoveResult } from "@/lib/destination-transfer";

interface MirrorDestinationEditorProps {
  organizationId: string;
  organizationName: string;
  currentDestination?: string;
  /**
   * Where this organization's repositories land when it has no override: what
   * the configured mirror strategy produces. Only the same-named organization
   * under `preserve`; the destination organization under `single-org` (#416).
   */
  defaultDestination: string;
  onUpdate: (newDestination: string | null) => Promise<void>;
  /**
   * Plan (dryRun) or perform the move of the organization's mirrors on the
   * destination (issue #400). Absent when the destination cannot move
   * repositories, which hides the option.
   */
  onMoveMirrors?: (newDestination: string | null, dryRun: boolean) => Promise<OrganizationMoveResult>;
  /** "Gitea" or "Forgejo", for the copy. */
  destinationLabel?: string;
  isUpdating?: boolean;
  className?: string;
  /**
   * Show only the destination and the edit button. The list view (#428)
   * already names the organization in its first column.
   */
  compact?: boolean;
}

const MAX_LISTED = 8;

function MoveList({ title, items }: { title: string; items: string[] }) {
  const t = useTranslations("organizations.destinationEditor");
  const shown = items.slice(0, MAX_LISTED);
  const rest = items.length - shown.length;
  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-sm font-medium">{title}</span>
        <span className="text-xs font-semibold tabular-nums text-muted-foreground">{items.length}</span>
      </div>
      <ul className="max-h-32 space-y-0.5 overflow-y-auto rounded-md border border-border bg-muted/30 px-3 py-2 font-mono text-[12px]">
        {shown.map((item) => (
          <li key={item} className="truncate" title={item}>
            {item}
          </li>
        ))}
        {rest > 0 && <li className="pt-1 font-sans text-muted-foreground">{t("andMore", { count: rest })}</li>}
      </ul>
    </div>
  );
}

/** "2 not mirrored yet, 1 already under acme"; the reasons come from the server. */
function summarizeSkipped(skipped: OrganizationMoveResult["plan"]["skipped"]): string {
  const counts = new Map<string, number>();
  for (const entry of skipped) counts.set(entry.reason, (counts.get(entry.reason) ?? 0) + 1);
  return Array.from(counts.entries())
    .map(([reason, count]) => `${count} ${reason}`)
    .join(", ");
}

export function MirrorDestinationEditor({
  organizationId,
  organizationName,
  currentDestination,
  defaultDestination,
  onUpdate,
  onMoveMirrors,
  destinationLabel = "Gitea",
  isUpdating = false,
  className,
  compact = false,
}: MirrorDestinationEditorProps) {
  const t = useTranslations("organizations.destinationEditor");
  const tOrg = useTranslations("organizations");
  const tCommon = useTranslations("common");
  const [isOpen, setIsOpen] = useState(false);
  const [editValue, setEditValue] = useState(currentDestination || "");
  const [isLoading, setIsLoading] = useState(false);
  const [moveMirrors, setMoveMirrors] = useState(false);
  const [plan, setPlan] = useState<OrganizationMoveResult | null>(null);
  const [pendingDestination, setPendingDestination] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [applying, setApplying] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  // Any stored destination is an override, including one that spells out what
  // the strategy would have picked anyway. Clearing it is the only way back.
  const hasOverride = Boolean(currentDestination);
  const effectiveDestination = currentDestination || defaultDestination;
  const canMove = typeof onMoveMirrors === "function";

  // The value is passed in rather than read from state so Reset can save the
  // cleared field right away: setEditValue does not update this closure.
  const handleSave = async (rawValue: string = editValue) => {
    const newDestination = resolveDestinationSaveValue(rawValue);

    setIsLoading(true);
    try {
      if (moveMirrors && onMoveMirrors) {
        // Plan first; the confirmation shows exactly what would move.
        const preview = await onMoveMirrors(newDestination, true);
        if (preview.plan.moves.length === 0) {
          await onUpdate(newDestination);
          setIsOpen(false);
          toast.success(
            preview.plan.skipped.length === 0
              ? t("nothingMirroredYet")
              : t("nothingToMove", { reasons: summarizeSkipped(preview.plan.skipped) })
          );
          return;
        }
        setPlan(preview);
        setPendingDestination(newDestination);
        setConfirmError(null);
        setIsOpen(false);
        setConfirmOpen(true);
        return;
      }

      await onUpdate(newDestination);
      setIsOpen(false);
      toast.success(
        newDestination 
          ? t("updatedTo", { destination: newDestination })
          : t("resetToDefaultDone")
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("updateFailed"));
    } finally {
      setIsLoading(false);
    }
  };

  const handleConfirmMove = async () => {
    if (!onMoveMirrors) return;
    setApplying(true);
    setConfirmError(null);
    try {
      const result = await onMoveMirrors(pendingDestination, false);
      setConfirmOpen(false);
      // One message: each count after "moved" shows only when it is not zero.
      const summary = t("moveSummary", {
        moved: result.moved.length,
        pending: result.pending.length,
        recorded: result.recorded.length,
        failed: result.failed.length,
      });
      if (result.failed.length > 0) {
        toast.error(summary, { description: result.failed[0]?.error });
      } else {
        toast.success(summary);
      }
    } catch (error) {
      setConfirmError(error instanceof Error ? error.message : tOrg("moveMirrorsFailed"));
    } finally {
      setApplying(false);
    }
  };

  const handleReset = async () => {
    setEditValue("");
    await handleSave("");
  };

  const handleCancel = () => {
    setEditValue(currentDestination || "");
    setIsOpen(false);
  };

  const moveCount = plan?.plan.moves.length ?? 0;
  const targetOwners = Array.from(
    new Set((plan?.plan.moves ?? []).map((entry) => entry.to.slice(0, entry.to.indexOf("/"))))
  );
  const targetLabel = pendingDestination ?? (targetOwners.length === 1 ? targetOwners[0] : t("theirDefaultOwner"));

  return (
    <div className={cn("flex items-center gap-2 w-full", className)}>
      <div className={cn(
        "flex items-center gap-1.5 text-muted-foreground min-w-0 flex-1",
        compact ? "text-sm" : "text-xs"
      )}>
        {!compact && (
          <>
            <Building2 className="h-3 w-3 flex-shrink-0" />
            <span className="font-medium truncate">{organizationName}</span>
            <ArrowRight className="h-3 w-3 flex-shrink-0" />
          </>
        )}
        <span
          className={cn(
            "font-medium truncate",
            compact && "text-foreground",
            hasOverride && "text-orange-600 dark:text-orange-400"
          )}
          title={effectiveDestination}
        >
          {effectiveDestination}
        </span>
        {hasOverride && (
          <Badge variant="outline" className="h-4 px-1 text-[10px] border-orange-600 text-orange-600 dark:border-orange-400 dark:text-orange-400 flex-shrink-0">
            {t("customBadge")}
          </Badge>
        )}
      </div>

      <Popover open={isOpen} onOpenChange={setIsOpen}>
        <PopoverTrigger asChild>
          <Button
            size="sm"
            variant="ghost"
            className="h-10 w-10 sm:h-6 sm:w-6 p-0 opacity-60 hover:opacity-100"
            title={t("editTitle")}
            disabled={isUpdating || isLoading}
          >
            <Edit3 className="h-5 w-5 sm:h-3 sm:w-3" />
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-80" align="end">
          <div className="space-y-4">
            <div>
              <h4 className="font-medium text-sm mb-1">{t("heading")}</h4>
              <p className="text-xs text-muted-foreground">
                {t("description", { destination: destinationLabel })}
              </p>
            </div>

            <div className="space-y-3">
              {/* Visual Preview */}
              <div className="rounded-md bg-muted/50 p-3 space-y-2">
                <div className="text-xs font-medium text-muted-foreground">{t("preview")}</div>
                <div className="flex items-center gap-2 text-sm">
                  <div className="flex items-center gap-1.5">
                    <Building2 className="h-4 w-4 text-muted-foreground" />
                    <span>{organizationName}</span>
                  </div>
                  <ArrowRight className="h-4 w-4 text-muted-foreground" />
                  <div className="flex items-center gap-1.5">
                    <Building2 className="h-4 w-4 text-primary" />
                    <span className="font-medium text-primary">
                      {editValue.trim() || defaultDestination}
                    </span>
                  </div>
                </div>
              </div>

              {/* Input Field */}
              <div className="space-y-2">
                <Label htmlFor="destination" className="text-xs">
                  {t("destinationOrganization")}
                </Label>
                <Input
                  id="destination"
                  value={editValue}
                  onChange={(e) => setEditValue(e.target.value)}
                  placeholder={defaultDestination}
                  className="h-8"
                  disabled={isLoading}
                />
                <p className="text-xs text-muted-foreground">
                  {t("leaveEmptyHint", { default: defaultDestination })}
                </p>
              </div>

              {canMove && (
                <label className="flex cursor-pointer items-start gap-2 text-xs">
                  <Checkbox
                    checked={moveMirrors}
                    onCheckedChange={(checked) => setMoveMirrors(checked === true)}
                    disabled={isLoading}
                    className="mt-0.5"
                  />
                  <span className="min-w-0">
                    {t("alsoMove", { destination: destinationLabel })}
                    <span className="block text-muted-foreground">
                      {moveMirrors ? t("alsoMoveOn") : t("alsoMoveOff")}
                    </span>
                  </span>
                </label>
              )}

              {/* Quick Actions */}
              {hasOverride && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleReset}
                  disabled={isLoading}
                  className="w-full h-8 text-xs"
                >
                  <RotateCcw className="h-3 w-3 mr-2" />
                  {t("resetToDefault", { default: defaultDestination })}
                </Button>
              )}
            </div>

            {/* Action Buttons */}
            <div className="flex gap-2 justify-end">
              <Button
                variant="outline"
                size="sm"
                onClick={handleCancel}
                disabled={isLoading}
              >
                {tCommon("cancel")}
              </Button>
              <Button
                size="sm"
                onClick={() => void handleSave()}
                disabled={isLoading || (editValue.trim() === (currentDestination || ""))}
              >
                {isLoading ? (
                  <>
                    <CheckCircle2 className="h-3 w-3 mr-2 animate-spin" />
                    {tCommon("saving")}
                  </>
                ) : (
                  tCommon("save")
                )}
              </Button>
            </div>
          </div>
        </PopoverContent>
      </Popover>

      {/* The confirmation lives outside the popover, which closes (and would
          unmount it) as soon as the dialog takes focus. */}
      <Dialog
        open={confirmOpen}
        onOpenChange={(open) => {
          if (!open && !applying) setConfirmOpen(false);
        }}
      >
        <DialogContent className="sm:max-w-[560px]">
          <DialogHeader>
            <DialogTitle>
              {t("moveTitle", { count: moveCount, target: targetLabel })}
            </DialogTitle>
            <DialogDescription>
              {t("moveDescription", { destination: destinationLabel, target: targetLabel })}
            </DialogDescription>
          </DialogHeader>
          {plan && (
            <div className="min-w-0 space-y-4">
              <MoveList
                title={t("willMove")}
                items={plan.plan.moves.map((entry) => t("moveItem", { from: entry.from, to: entry.to }))}
              />
              {plan.plan.skipped.length > 0 && (
                <MoveList
                  title={t("leftAlone")}
                  items={plan.plan.skipped.map((entry) => `${entry.fullName} (${entry.reason})`)}
                />
              )}
              <p className="text-[12px] text-muted-foreground">
                {t("acceptanceNote", { destination: destinationLabel, target: targetLabel })}
              </p>
              {confirmError && (
                <p className="rounded-md border border-rose-500/30 bg-rose-500/5 px-3 py-2 text-sm text-rose-500">
                  {confirmError}
                </p>
              )}
            </div>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setConfirmOpen(false)} disabled={applying}>
              {tCommon("cancel")}
            </Button>
            <Button type="button" onClick={() => void handleConfirmMove()} disabled={applying}>
              {applying ? <LoaderCircle className="h-4 w-4 animate-spin" /> : null}
              {t("moveButton", { count: moveCount })}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
