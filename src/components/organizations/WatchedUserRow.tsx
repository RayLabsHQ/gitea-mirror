import { AlertCircle, RefreshCw } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { hasMirrorOverrides } from "@/lib/utils/mirror-overrides";
import { withBase } from "@/lib/base-path";
import { SOURCE_PROVIDER_ICONS } from "@/lib/source-providers/icons";
import { SOURCE_PROVIDER_LABELS } from "@/lib/source-providers/kinds";
import { SiGithub } from "react-icons/si";
import { DestinationIcon, type destinationInfo } from "@/components/destination/DestinationIcon";
import type { SourceApiRecord } from "@/types/config";
import type { WatchedUserRecord } from "@/types/watched-users";
import {
  WatchActionsMenu,
  WatchAvatar,
  TypePill,
  formatLastDiscovered,
  type WatchedUserActions,
} from "./WatchedUsers";

export interface WatchedUserRowProps {
  watch: WatchedUserRecord;
  actions: WatchedUserActions;
  /** Connected sources, to name the one the account is listed through. */
  sources?: SourceApiRecord[];
  /** The Source column only appears when more than one source is connected. */
  hasMultipleSources: boolean;
  destination: ReturnType<typeof destinationInfo>;
  destinationUrl: string | null;
  destinationTooltip: string;
  /** Where the repositories land when the watch has no destination of its own. */
  defaultDestination: string;
}

/**
 * A watched account in the compact list view. It takes the same columns as an
 * organization row: an account is a source of repositories, not a membership,
 * so the columns that describe a membership are filled with what the watch
 * itself carries.
 */
export function WatchedUserRow({
  watch,
  actions,
  sources,
  hasMultipleSources,
  destination,
  destinationUrl,
  destinationTooltip,
  defaultDestination,
}: WatchedUserRowProps) {
  const pinnedSource = watch.sourceId
    ? sources?.find((source) => source.id === watch.sourceId)
    : undefined;
  const provider = pinnedSource?.provider ?? "github";
  const SourceIcon = SOURCE_PROVIDER_ICONS[provider] ?? SiGithub;
  const busy = actions.busyIds.has(watch.id);
  const profileUrl = watch.profileUrl || `https://github.com/${watch.login}`;
  const destinationName = watch.destinationOrg?.trim() || defaultDestination;

  return (
    <div
      data-testid="watched-user-row"
      className={cn(
        "group min-h-[48px] flex items-center border-b last:border-b-0 hover:bg-muted/50",
        busy && "opacity-75"
      )}
    >
      {/* Account */}
      <div className="h-full px-3 py-2 flex items-center gap-2 flex-[2.2] min-w-0 sticky left-0 z-10 bg-background before:absolute before:inset-0 before:-z-10 group-hover:before:bg-muted/50">
        <WatchAvatar watch={watch} className="h-7 w-7" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 min-w-0">
            <a
              href={`${withBase("/repositories")}?organization=${encodeURIComponent(destinationName)}`}
              className="font-medium hover:underline truncate"
              title={`Show the repositories in ${destinationName}`}
            >
              {watch.login}
            </a>
            <TypePill />
            {hasMirrorOverrides(watch.mirrorOverrides) && (
              <Badge
                variant="outline"
                className="shrink-0 px-1.5 text-[11px] font-normal text-amber-600 dark:text-amber-400 border-amber-500/40"
                title="This account overrides the global mirror options"
              >
                Custom
              </Badge>
            )}
          </div>
          {watch.errorMessage && (
            <p className="text-xs text-destructive truncate" title={watch.errorMessage}>
              {watch.errorMessage}
            </p>
          )}
        </div>
      </div>

      {/* Source (multi-source only) */}
      {hasMultipleSources && (
        <div className="h-full px-3 py-2 flex items-center min-w-0 flex-[1.1]">
          <span
            className="flex items-center gap-1.5 text-sm truncate"
            title={`Source: ${pinnedSource?.name ?? "Every source"}`}
          >
            {pinnedSource ? (
              <SourceIcon className="h-3.5 w-3.5 shrink-0" />
            ) : null}
            <span className="truncate">
              {pinnedSource?.name ?? "Every source"}
            </span>
          </span>
        </div>
      )}

      {/* Destination */}
      <div className="h-full px-3 py-2 flex items-center min-w-0 flex-[1.6]">
        <p
          className="text-sm truncate"
          title={
            watch.destinationOrg?.trim()
              ? `Set in the settings of ${watch.login}`
              : `From the global mirror strategy; change it in the settings of ${watch.login}`
          }
        >
          {destinationName}
        </p>
      </div>

      {/* Repositories */}
      <div className="h-full px-3 py-2 flex items-center flex-[1] min-w-0">
        <div className="min-w-0">
          <p className="text-sm">
            <span className="font-semibold tabular-nums">{watch.repositoryCount}</span>
            <span className="text-muted-foreground ml-1">
              {watch.repositoryCount === 1 ? "repository" : "repositories"}
            </span>
          </p>
          <p className="text-xs text-muted-foreground tabular-nums">
            {watch.mirroredRepositoryCount} mirrored
          </p>
        </div>
      </div>

      {/* Last Mirrored: for an account this is the last discovery run */}
      <div className="h-full px-3 py-2 flex items-center flex-[1]">
        <p className="text-sm" title={watch.discoveryInterval ? `Checked every ${watch.discoveryInterval}` : undefined}>
          {formatLastDiscovered(watch.lastDiscoveredAt)}
        </p>
      </div>

      {/* Status */}
      <div className="h-full px-3 py-2 flex items-center flex-[0.9]">
        {watch.errorMessage ? (
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <Badge variant="destructive" className="cursor-help flex items-center gap-1">
                  <AlertCircle className="h-3 w-3" />
                  {watch.enabled ? "Failed" : "Paused"}
                </Badge>
              </TooltipTrigger>
              <TooltipContent className="max-w-xs">
                <p className="text-sm">{watch.errorMessage}</p>
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        ) : (
          <Badge variant={watch.enabled ? "secondary" : "outline"}>
            {watch.enabled ? "Watching" : "Paused"}
          </Badge>
        )}
      </div>

      {/* Actions */}
      <div className="h-full px-3 py-2 flex items-center gap-1 flex-[1.3]">
        <Button
          size="sm"
          variant="outline"
          onClick={() => actions.discover(watch)}
          disabled={busy}
          title="Look for new repositories now"
        >
          <RefreshCw className={cn("h-4 w-4 mr-1.5", busy && "animate-spin")} />
          Check
        </Button>
        <WatchActionsMenu
          watch={watch}
          disabled={busy}
          onSettings={() => actions.edit(watch)}
          onMirrorOptions={() => actions.mirrorOptions(watch)}
          onMirror={() => actions.mirror(watch)}
          onToggleEnabled={() => actions.toggleEnabled(watch)}
          onStop={() => actions.stop(watch)}
          triggerClassName="h-8 w-8"
        />
      </div>

      {/* Links */}
      <div className="h-full px-3 py-2 flex items-center justify-center gap-x-1 flex-[0.6]">
        {destinationUrl ? (
          <Button variant="ghost" size="icon" asChild className="h-8 w-8">
            <a
              href={destinationUrl}
              target="_blank"
              rel="noopener noreferrer"
              title={destinationTooltip}
            >
              <DestinationIcon provider={destination.provider} className="h-4 w-4" />
            </a>
          </Button>
        ) : (
          <Button variant="ghost" size="icon" disabled title={destinationTooltip} className="h-8 w-8">
            <DestinationIcon provider={destination.provider} className="h-4 w-4" />
          </Button>
        )}
        <Button variant="ghost" size="icon" asChild className="h-8 w-8">
          <a
            href={profileUrl}
            target="_blank"
            rel="noopener noreferrer"
            title={`View ${watch.login} on ${SOURCE_PROVIDER_LABELS[provider] ?? "GitHub"}`}
          >
            <SourceIcon className="h-4 w-4" />
          </a>
        </Button>
      </div>
    </div>
  );
}
