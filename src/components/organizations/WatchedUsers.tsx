import { useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  AlertCircle,
  ArrowDownToLine,
  MoreVertical,
  RefreshCw,
  Settings2,
  SlidersHorizontal,
  Trash2,
  User as UserIcon,
} from "lucide-react";
import { SiGithub } from "react-icons/si";
import { toast } from "sonner";
import { apiRequest, cn, parseErrorMessage, showErrorToast } from "@/lib/utils";
import { DestinationIcon, type destinationInfo } from "@/components/destination/DestinationIcon";
import { MirrorOverridesDialog } from "@/components/config/MirrorOverridesDialog";
import { hasMirrorOverrides, mirrorOptionsToFlags } from "@/lib/utils/mirror-overrides";
import { useGiteaConfig } from "@/hooks/useGiteaConfig";
import type { MirrorOverrides } from "@/lib/db/schema";
import { SOURCE_PROVIDER_ICONS } from "@/lib/source-providers/icons";
import {
  SOURCE_PROVIDER_LABELS,
  sourceKindSupportsUserListings,
} from "@/lib/source-providers/kinds";
import type { SourceApiRecord } from "@/types/config";
import type {
  UpdateWatchedUserRequest,
  WatchedUserDiscoverySummary,
  WatchedUserFormRequest,
  WatchedUserRecord,
} from "@/types/watched-users";

const inputClassName =
  "w-full rounded-md border border-input bg-background px-3 py-2 text-sm shadow-sm transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

/** shadcn selects cannot carry an empty value, so the inherit options use this. */
const INHERIT = "inherit";

const AUTO_MIRROR_VALUES = {
  [INHERIT]: null,
  on: true,
  off: false,
} as const;

/**
 * Says when a watch was last listed. Discovery runs on the scheduler, so the
 * page shows the relative time rather than a fixed timestamp.
 */
export function formatLastDiscovered(value: string | null): string {
  if (!value) return "not checked yet";
  const then = new Date(value).getTime();
  if (Number.isNaN(then)) return "not checked yet";
  const minutes = Math.round((Date.now() - then) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
}

function summarizeDiscovery(result: WatchedUserDiscoverySummary): string {
  if (!result.ran) return "This source cannot list user accounts.";
  if (result.imported === 0 && result.renamed === 0) {
    return `${result.listed} repositories listed, nothing new.`;
  }
  const parts = [`${result.imported} new`];
  if (result.renamed > 0) parts.push(`${result.renamed} renamed`);
  return `${result.listed} listed, ${parts.join(", ")}.`;
}

interface WatchedUserFormDialogProps {
  open: boolean;
  setOpen: (open: boolean) => void;
  /** The row being edited; omitted for the add dialog. */
  watch?: WatchedUserRecord | null;
  sources?: SourceApiRecord[];
  onSubmit: (body: WatchedUserFormRequest) => Promise<void>;
}

/**
 * The settings of one watch. Adding takes the account name (a profile URL works
 * too); editing leaves it out, since the login is what the row is keyed on.
 */
function WatchedUserFormDialog({
  open,
  setOpen,
  watch,
  sources,
  onSubmit,
}: WatchedUserFormDialogProps) {
  const isEdit = !!watch;
  const githubSources = useMemo(
    () => (sources ?? []).filter((source) => sourceKindSupportsUserListings(source.provider)),
    [sources]
  );

  const [user, setUser] = useState("");
  const [sourceId, setSourceId] = useState(INHERIT);
  const [interval, setInterval] = useState("");
  const [autoMirror, setAutoMirror] = useState<string>(INHERIT);
  const [destinationOrg, setDestinationOrg] = useState("");
  const [error, setError] = useState("");
  const [isSaving, setIsSaving] = useState(false);

  // Re-seed the fields whenever the dialog opens, so a previous row's values
  // never linger into the next one.
  useEffect(() => {
    if (!open) return;
    setError("");
    setUser("");
    setSourceId(watch?.sourceId ?? INHERIT);
    setInterval(watch?.discoveryInterval ?? "");
    setAutoMirror(
      watch?.autoMirror === true ? "on" : watch?.autoMirror === false ? "off" : INHERIT
    );
    setDestinationOrg(watch?.destinationOrg ?? "");
  }, [open, watch]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isEdit && !user.trim()) {
      setError("Enter the account name, for example torvalds.");
      return;
    }

    const body: WatchedUserFormRequest = {
      discoveryInterval: interval.trim() || null,
      autoMirror: AUTO_MIRROR_VALUES[autoMirror as keyof typeof AUTO_MIRROR_VALUES] ?? null,
      destinationOrg: destinationOrg.trim() || null,
    };
    // Adding rejects a null source, so an unpinned new watch leaves the field
    // out; editing sends null to clear a pin that was set before.
    if (sourceId !== INHERIT || isEdit) {
      body.sourceId = sourceId === INHERIT ? null : sourceId;
    }
    if (!isEdit) body.user = user.trim();

    try {
      setIsSaving(true);
      setError("");
      await onSubmit(body);
      setOpen(false);
    } catch (err) {
      setError(parseErrorMessage(err).title || "Could not save the watched account.");
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="w-[calc(100%-2rem)] sm:max-w-[425px] gap-0 gap-y-6 mx-4 sm:mx-0">
        <DialogHeader>
          <DialogTitle>{isEdit ? `Settings for ${watch?.login}` : "Add user"}</DialogTitle>
          <DialogDescription>
            Gitea Mirror lists the public repositories of this account and mirrors
            them like any other repository. No access to the account is needed.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="flex flex-col gap-y-6">
          <div className="space-y-4">
            {!isEdit && (
              <div>
                <label htmlFor="watched-user-name" className="block text-sm font-medium mb-1.5">
                  GitHub user
                </label>
                <input
                  id="watched-user-name"
                  type="text"
                  value={user}
                  onChange={(e) => setUser(e.target.value)}
                  className={inputClassName}
                  placeholder="e.g. https://github.com/torvalds"
                  autoComplete="off"
                  autoFocus
                />
                <p className="mt-1.5 text-xs text-muted-foreground">
                  A username or a profile URL. Organizations are added as
                  organizations instead.
                </p>
              </div>
            )}

            <div>
              <label htmlFor="watched-user-source" className="block text-sm font-medium mb-1.5">
                Source
              </label>
              <Select value={sourceId} onValueChange={setSourceId}>
                <SelectTrigger id="watched-user-source" className="w-full">
                  <SelectValue placeholder="Primary source" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={INHERIT}>
                    <span className="flex items-center gap-2">
                      <SiGithub className="h-3.5 w-3.5" />
                      Primary source
                    </span>
                  </SelectItem>
                  {githubSources.map((source) => {
                    const SourceIcon = SOURCE_PROVIDER_ICONS[source.provider] ?? SiGithub;
                    return (
                      <SelectItem key={source.id} value={source.id}>
                        <span className="flex items-center gap-2">
                          <SourceIcon className="h-3.5 w-3.5" />
                          {source.name}
                        </span>
                      </SelectItem>
                    );
                  })}
                </SelectContent>
              </Select>
              <p className="mt-1.5 text-xs text-muted-foreground">
                Which connection lists the repositories. Without a choice, the
                primary source is used, and without any source GitHub is read
                anonymously.
              </p>
            </div>

            <div>
              <label htmlFor="watched-user-interval" className="block text-sm font-medium mb-1.5">
                Discovery interval{" "}
                <span className="font-normal text-muted-foreground">(optional)</span>
              </label>
              <input
                id="watched-user-interval"
                type="text"
                value={interval}
                onChange={(e) => setInterval(e.target.value)}
                className={inputClassName}
                placeholder="8h"
                autoComplete="off"
              />
              <p className="mt-1.5 text-xs text-muted-foreground">
                How often the account is listed again, for example 30m or 8h.
                Empty follows the sync interval.
              </p>
            </div>

            <div>
              <label htmlFor="watched-user-auto-mirror" className="block text-sm font-medium mb-1.5">
                Automatic mirroring
              </label>
              <Select value={autoMirror} onValueChange={setAutoMirror}>
                <SelectTrigger id="watched-user-auto-mirror" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={INHERIT}>Follow the global setting</SelectItem>
                  <SelectItem value="on">Always mirror new repositories</SelectItem>
                  <SelectItem value="off">Only register them</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div>
              <label htmlFor="watched-user-destination" className="block text-sm font-medium mb-1.5">
                Destination organization{" "}
                <span className="font-normal text-muted-foreground">(optional)</span>
              </label>
              <input
                id="watched-user-destination"
                type="text"
                value={destinationOrg}
                onChange={(e) => setDestinationOrg(e.target.value)}
                className={inputClassName}
                placeholder="archive"
                autoComplete="off"
              />
              <p className="mt-1.5 text-xs text-muted-foreground">
                Where the mirrors are created. Empty follows the mirror strategy.
              </p>
            </div>

            {error && <p className="text-sm text-red-500 mt-1">{error}</p>}
          </div>

          <div className="flex justify-between">
            <Button type="button" variant="outline" disabled={isSaving} onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={isSaving}>
              {isSaving ? (
                <RefreshCw className="h-4 w-4 animate-spin" />
              ) : isEdit ? (
                "Save"
              ) : (
                "Watch user"
              )}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** The account avatar, with a placeholder when GitHub gave us nothing. */
export function WatchAvatar({
  watch,
  className,
}: {
  watch: WatchedUserRecord;
  className: string;
}) {
  return watch.avatarUrl ? (
    <img
      src={watch.avatarUrl}
      alt=""
      className={cn(className, "shrink-0 rounded-full")}
      loading="lazy"
    />
  ) : (
    <span
      className={cn(
        className,
        "flex shrink-0 items-center justify-center rounded-full bg-muted"
      )}
    >
      <UserIcon className="h-4 w-4 text-muted-foreground" />
    </span>
  );
}

/** The tag that tells an account card apart from an organization card. */
export function TypePill() {
  return (
    <span className="text-xs px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 dark:bg-emerald-900 dark:text-emerald-200">
      User
    </span>
  );
}

/**
 * How a watch deviates from the defaults, shown as badges so the differences
 * are visible without opening either dialog.
 */
export function WatchBadges({ watch }: { watch: WatchedUserRecord }) {
  return (
    <>
      {watch.autoMirror === true && (
        <Badge variant="outline" className="text-[10px]">
          Always mirror
        </Badge>
      )}
      {watch.autoMirror === false && (
        <Badge variant="outline" className="text-[10px]">
          Register only
        </Badge>
      )}
      {watch.destinationOrg && (
        <Badge variant="outline" className="text-[10px]">
          {watch.destinationOrg}
        </Badge>
      )}
      {hasMirrorOverrides(watch.mirrorOverrides) && (
        <Badge
          variant="outline"
          className="text-[10px] text-amber-600 dark:text-amber-400 border-amber-500/40"
          title="This account overrides the global mirror options"
        >
          Custom options
        </Badge>
      )}
      {!watch.enabled && (
        <Badge variant="secondary" className="text-[10px]">
          Paused
        </Badge>
      )}
    </>
  );
}

/** The overflow menu, shared by the card, the mobile row and the list row. */
export function WatchActionsMenu({
  watch,
  disabled,
  onSettings,
  onMirrorOptions,
  onMirror,
  onDiscover,
  onToggleEnabled,
  onStop,
  triggerClassName = "h-10 w-10",
}: {
  watch: WatchedUserRecord;
  disabled: boolean;
  onSettings: () => void;
  /** Only the list row needs this; the card has its own button. */
  onMirrorOptions?: () => void;
  /** The list row has no mirror button of its own, the card has one. */
  onMirror?: () => void;
  /** The card has a Check now button, the list row uses the menu. */
  onDiscover?: () => void;
  onToggleEnabled: () => void;
  onStop: () => void;
  triggerClassName?: string;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className={triggerClassName}
          title="More actions"
          aria-label={`More actions for ${watch.login}`}
          disabled={disabled}
        >
          <MoreVertical className="h-4 w-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {onDiscover && (
          <DropdownMenuItem onClick={onDiscover}>
            <RefreshCw className="h-4 w-4 mr-2" />
            Check now
          </DropdownMenuItem>
        )}
        {onMirror && (
          <DropdownMenuItem onClick={onMirror}>
            <ArrowDownToLine className="h-4 w-4 mr-2" />
            Mirror now
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onClick={onSettings}>
          <Settings2 className="h-4 w-4 mr-2" />
          Settings
        </DropdownMenuItem>
        {onMirrorOptions && (
          <DropdownMenuItem onClick={onMirrorOptions}>
            <SlidersHorizontal className="h-4 w-4 mr-2" />
            Mirror options
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onClick={onToggleEnabled}>
          <UserIcon className="h-4 w-4 mr-2" />
          {watch.enabled ? "Pause watching" : "Resume watching"}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          className="text-destructive focus:text-destructive"
          onClick={onStop}
        >
          <Trash2 className="h-4 w-4 mr-2" />
          Stop watching
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export interface WatchedUsersOptions {
  /** Connected sources, for the source picker. */
  sources?: SourceApiRecord[];
  /** The add dialog is opened from the floating add menu as well. */
  isAddOpen: boolean;
  setIsAddOpen: (open: boolean) => void;
}

/** What a card or a list row can do with one watched account. */
export interface WatchedUserActions {
  /** Accounts with a request in flight, so the row can show its spinner. */
  busyIds: Set<string>;
  discover: (watch: WatchedUserRecord) => void;
  /** Mirror everything this account brought in that has no mirror yet. */
  mirror: (watch: WatchedUserRecord) => void;
  edit: (watch: WatchedUserRecord) => void;
  toggleEnabled: (watch: WatchedUserRecord) => void;
  stop: (watch: WatchedUserRecord) => void;
  mirrorOptions: (watch: WatchedUserRecord) => void;
}

/**
 * The watched accounts of this user. A watch is a subscription to one public
 * account: discovery registers its repositories, and everything after that is
 * the normal mirror path. The state lives here and the page hands the accounts
 * to the organization list, which shows them in the same grid as the
 * organizations; this hook only owns the dialogs that go with them.
 */
export function useWatchedUsers({
  sources,
  isAddOpen,
  setIsAddOpen,
}: WatchedUsersOptions) {
  const [watches, setWatches] = useState<WatchedUserRecord[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [watchToEdit, setWatchToEdit] = useState<WatchedUserRecord | null>(null);
  const [watchToDelete, setWatchToDelete] = useState<WatchedUserRecord | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const [overridesTarget, setOverridesTarget] = useState<WatchedUserRecord | null>(null);
  const { giteaConfig, mirrorOptions, advancedOptions } = useGiteaConfig();

  const fetchWatches = useCallback(async () => {
    try {
      const response = await apiRequest<{
        watchedUsers?: WatchedUserRecord[];
      }>("/watched-users");
      setWatches(response.watchedUsers ?? []);
      return true;
    } catch (err) {
      showErrorToast(err, toast);
      return false;
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchWatches();
  }, [fetchWatches]);

  const setBusy = useCallback((id: string, busy: boolean) => {
    setBusyIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const handleAdd = async (body: WatchedUserFormRequest) => {
    const response = await apiRequest<{
      watchedUser?: WatchedUserRecord;
      discovery?: WatchedUserDiscoverySummary;
    }>("/watched-users", { method: "POST", data: body });
    if (response.watchedUser) {
      setWatches((prev) =>
        prev.some((row) => row.id === response.watchedUser!.id)
          ? prev.map((row) => (row.id === response.watchedUser!.id ? response.watchedUser! : row))
          : [response.watchedUser!, ...prev]
      );
    }
    if (response.discovery) {
      // The first pass runs with the request, so its result is worth showing.
      toast(summarizeDiscovery(response.discovery));
    }
  };

  const handleUpdate = async (id: string, body: UpdateWatchedUserRequest) => {
    setBusy(id, true);
    try {
      const response = await apiRequest<{ watchedUser?: WatchedUserRecord }>(
        `/watched-users/${id}`,
        { method: "PATCH", data: body }
      );
      if (response.watchedUser) {
        setWatches((prev) => prev.map((row) => (row.id === id ? response.watchedUser! : row)));
      }
    } finally {
      setBusy(id, false);
    }
  };

  /**
   * Save what this account mirrors. null clears every pin, which puts the
   * repositories back on the global options.
   */
  const handleUpdateMirrorOverrides = async (
    id: string,
    overrides: MirrorOverrides | null
  ) => {
    const response = await apiRequest<{ watchedUser?: WatchedUserRecord }>(
      `/watched-users/${id}`,
      { method: "PATCH", data: { mirrorOverrides: overrides } }
    );
    if (response.watchedUser) {
      setWatches((prev) =>
        prev.map((row) => (row.id === id ? response.watchedUser! : row))
      );
    }
    toast(
      overrides ? "Mirror options updated." : "Mirror options reset to the global settings."
    );
  };

  const handleDiscover = async (watch: WatchedUserRecord) => {
    setBusy(watch.id, true);
    try {
      const response = await apiRequest<{
        discovery?: WatchedUserDiscoverySummary;
        watchedUser?: WatchedUserRecord;
      }>(`/watched-users/${watch.id}/discover`, { method: "POST" });
      if (response.watchedUser) {
        setWatches((prev) =>
          prev.map((row) => (row.id === watch.id ? response.watchedUser! : row))
        );
      }
      if (response.discovery) {
        toast(summarizeDiscovery(response.discovery));
      }
    } catch (err) {
      showErrorToast(err, toast);
      await fetchWatches();
    } finally {
      setBusy(watch.id, false);
    }
  };

  /**
   * Mirror every repository of this account that has no mirror yet. The pass
   * lists the account first, so what was published since the last run is
   * included; the git work runs in the background and the counts arrive with
   * the job events.
   */
  const handleMirror = async (watch: WatchedUserRecord) => {
    setBusy(watch.id, true);
    try {
      const response = await apiRequest<{
        message?: string;
        queued?: number;
        watchedUser?: WatchedUserRecord;
      }>(`/watched-users/${watch.id}/mirror`, { method: "POST" });
      if (response.watchedUser) {
        setWatches((prev) =>
          prev.map((row) => (row.id === watch.id ? response.watchedUser! : row))
        );
      }
      if (response.message) {
        toast(response.message);
      }
    } catch (err) {
      showErrorToast(err, toast);
      await fetchWatches();
    } finally {
      setBusy(watch.id, false);
    }
  };

  const handleDelete = async () => {
    if (!watchToDelete) return;
    setIsDeleting(true);
    try {
      await apiRequest(`/watched-users/${watchToDelete.id}`, { method: "DELETE" });
      setWatches((prev) => prev.filter((row) => row.id !== watchToDelete.id));
      setWatchToDelete(null);
    } catch (err) {
      showErrorToast(err, toast);
    } finally {
      setIsDeleting(false);
    }
  };

  // The same editor the organization cards use. A watch is a collection tier
  // next to an organization, so it gets the organization option set including
  // the fork switch that decides what discovery registers at all.
  const overridesDialog = (
    <MirrorOverridesDialog
      open={!!overridesTarget}
      onOpenChange={(open) => {
        if (!open) setOverridesTarget(null);
      }}
      targetKind="organization"
      targetName={overridesTarget?.login ?? ""}
      // No organization row stands behind a watch, so the tag-rule preview has
      // no repository list to offer and leaves that section out.
      targetId={null}
      value={overridesTarget?.mirrorOverrides ?? null}
      destinationProvider={giteaConfig?.provider}
      inheritedFrom={{
        ...mirrorOptionsToFlags(mirrorOptions),
        skipForks: !!advancedOptions?.skipForks,
      }}
      inheritedLabel="global settings"
      onSave={async (overrides) => {
        if (overridesTarget?.id) {
          await handleUpdateMirrorOverrides(overridesTarget.id, overrides);
        }
      }}
    />
  );

  const actions: WatchedUserActions = {
    busyIds,
    discover: (watch) => void handleDiscover(watch),
    mirror: (watch) => void handleMirror(watch),
    edit: (watch) => setWatchToEdit(watch),
    toggleEnabled: (watch) =>
      void handleUpdate(watch.id, { enabled: !watch.enabled }).catch((err) =>
        showErrorToast(err, toast)
      ),
    stop: (watch) => setWatchToDelete(watch),
    mirrorOptions: (watch) => setOverridesTarget(watch),
  };

  const dialogs = (
    <>
      {overridesDialog}

      <WatchedUserFormDialog
        open={isAddOpen}
        setOpen={setIsAddOpen}
        sources={sources}
        onSubmit={handleAdd}
      />
      <WatchedUserFormDialog
        open={!!watchToEdit}
        setOpen={(open) => {
          if (!open) setWatchToEdit(null);
        }}
        watch={watchToEdit}
        sources={sources}
        onSubmit={(body) => handleUpdate(watchToEdit!.id, body)}
      />

      <Dialog
        open={!!watchToDelete}
        onOpenChange={(open) => {
          if (!open) setWatchToDelete(null);
        }}
      >
        <DialogContent className="w-[calc(100%-2rem)] sm:max-w-[425px] gap-0 gap-y-6 mx-4 sm:mx-0">
          <DialogHeader>
            <DialogTitle>Stop watching {watchToDelete?.login}?</DialogTitle>
            <DialogDescription>
              The repositories this account brought in are removed from Gitea
              Mirror. Nothing is deleted in {watchToDelete?.destinationOrg ? watchToDelete.destinationOrg : "your Gitea"},
              so the mirrors keep the data already fetched.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setWatchToDelete(null)} disabled={isDeleting}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={() => void handleDelete()} disabled={isDeleting}>
              {isDeleting ? <RefreshCw className="h-4 w-4 animate-spin" /> : "Stop watching"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );

  return { watchedUsers: watches, isLoading, refresh: fetchWatches, actions, dialogs };
}

export interface WatchedUserCardProps {
  watch: WatchedUserRecord;
  /** Connected sources, to name the one the account is listed through. */
  sources?: SourceApiRecord[];
  actions: WatchedUserActions;
  /** The configured destination, for the link beside the actions. */
  destination: ReturnType<typeof destinationInfo>;
  /** Where this account's repositories live on the destination, if at all. */
  destinationUrl: string | null;
  destinationTooltip: string;
}

/** One watched account, as a card in the organization grid. */
export function WatchedUserCard({
  watch,
  sources,
  actions,
  destination,
  destinationUrl,
  destinationTooltip,
}: WatchedUserCardProps) {
  const pinnedSource = watch.sourceId
    ? sources?.find((source) => source.id === watch.sourceId)
    : undefined;
  const provider = pinnedSource?.provider ?? "github";
  const SourceIcon = SOURCE_PROVIDER_ICONS[provider] ?? SiGithub;
  const sourceLabel = SOURCE_PROVIDER_LABELS[provider] ?? "GitHub";
  const busy = actions.busyIds.has(watch.id);
  const profileUrl = watch.profileUrl || `https://github.com/${watch.login}`;

  return (
    <Card
      key={watch.id}
      className={cn(
        "overflow-hidden p-4 sm:p-6 transition-all hover:shadow-lg hover:border-foreground/10 w-full",
        busy && "opacity-75"
      )}
    >
      {/* Mobile layout */}
      <div className="flex flex-col gap-2 sm:hidden">
        <div className="flex items-start gap-3">
          <WatchAvatar watch={watch} className="h-8 w-8" />
          <div className="min-w-0 flex-1">
            <a
              href={watch.profileUrl || `https://github.com/${watch.login}`}
              target="_blank"
              rel="noreferrer"
              className="block truncate text-sm font-semibold hover:underline"
            >
              {watch.login}
            </a>
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <TypePill />
              <WatchBadges watch={watch} />
            </div>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span className="flex items-center gap-1">
            <SourceIcon className="h-3 w-3" />
            {pinnedSource?.name ?? SOURCE_PROVIDER_LABELS[provider]}
          </span>
          <span className="tabular-nums">
            {watch.mirroredRepositoryCount}/{watch.repositoryCount} mirrored
          </span>
          <span>{formatLastDiscovered(watch.lastDiscoveredAt)}</span>
          {watch.discoveryInterval && (
            <span>every {watch.discoveryInterval}</span>
          )}
        </div>
        {watch.errorMessage && (
          <p className="flex items-center gap-1.5 text-xs text-red-500">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">{watch.errorMessage}</span>
          </p>
        )}
      </div>

      {/* Desktop layout */}
      <div className="hidden sm:block">
        <div className="mb-4 flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <WatchAvatar watch={watch} className="h-10 w-10" />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <a
                  href={watch.profileUrl || `https://github.com/${watch.login}`}
                  target="_blank"
                  rel="noreferrer"
                  className="truncate text-xl font-semibold hover:underline"
                >
                  {watch.login}
                </a>
                <TypePill />
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                <span className="flex items-center gap-1">
                  <SourceIcon className="h-3 w-3" />
                  {pinnedSource?.name ?? SOURCE_PROVIDER_LABELS[provider]}
                </span>
                <span>{formatLastDiscovered(watch.lastDiscoveredAt)}</span>
                {watch.discoveryInterval && (
                  <span>every {watch.discoveryInterval}</span>
                )}
              </div>
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap justify-end gap-1">
            <WatchBadges watch={watch} />
          </div>
        </div>

        {watch.errorMessage && (
          <div className="mb-4 rounded-md border border-destructive/20 bg-destructive/10 p-3">
            <p className="flex items-center gap-1.5 text-xs text-destructive">
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">{watch.errorMessage}</span>
            </p>
          </div>
        )}

        <div className="grid grid-cols-2 gap-4 text-sm">
          <div>
            <p className="text-2xl font-semibold tabular-nums">
              {watch.repositoryCount}
            </p>
            <p className="text-xs text-muted-foreground">repositories found</p>
          </div>
          <div>
            <p className="text-2xl font-semibold tabular-nums">
              {watch.mirroredRepositoryCount}
            </p>
            <p className="text-xs text-muted-foreground">mirrored</p>
          </div>
        </div>
      </div>

      {/* Mobile actions */}
      <div className="mt-4 flex flex-col gap-2 sm:hidden">
        <div className="flex items-center gap-2">
          <Button
            className="h-10 flex-1"
            disabled={busy}
            onClick={() => actions.mirror(watch)}
          >
            <ArrowDownToLine
              className={cn("h-4 w-4 mr-2", busy && "animate-spin")}
            />
            Mirror User
          </Button>
          <WatchActionsMenu
            watch={watch}
            disabled={busy}
            onSettings={() => actions.edit(watch)}
            onMirrorOptions={() => actions.mirrorOptions(watch)}
            onDiscover={() => actions.discover(watch)}
            onToggleEnabled={() => actions.toggleEnabled(watch)}
            onStop={() => actions.stop(watch)}
          />
        </div>

        <div className="flex items-center gap-2 justify-center">
          {destinationUrl ? (
            <Button
              variant="outline"
              size="default"
              asChild
              className="flex-1 h-10 min-w-0"
            >
              <a
                href={destinationUrl}
                target="_blank"
                rel="noopener noreferrer"
                title={destinationTooltip}
                className="flex items-center justify-center gap-2"
              >
                <DestinationIcon
                  provider={destination.provider}
                  className="h-4 w-4 flex-shrink-0"
                />
                <span className="text-xs">{destination.label}</span>
              </a>
            </Button>
          ) : (
            <Button
              variant="outline"
              size="default"
              disabled
              title={destinationTooltip}
              className="flex-1 h-10"
            >
              <DestinationIcon provider={destination.provider} className="h-4 w-4" />
              <span className="text-xs ml-2">{destination.label}</span>
            </Button>
          )}
          <Button
            variant="outline"
            size="default"
            asChild
            className="flex-1 h-10 min-w-0"
          >
            <a
              href={profileUrl}
              target="_blank"
              rel="noopener noreferrer"
              title={`View ${watch.login} on ${sourceLabel}`}
              className="flex items-center justify-center gap-2"
            >
              <SourceIcon className="h-4 w-4 flex-shrink-0" />
              <span className="text-xs">{sourceLabel}</span>
            </a>
          </Button>
        </div>
      </div>

      {/* Desktop actions. Same shape as an organization card: the action and
          the menu on the left, the destination and source links on the right. */}
      <div className="mt-4 hidden sm:flex flex-wrap items-center justify-between gap-y-2">
        <div className="flex items-center gap-2">
          <Button disabled={busy} onClick={() => actions.mirror(watch)}>
            <ArrowDownToLine
              className={cn("h-4 w-4 mr-2", busy && "animate-spin")}
            />
            Mirror User
          </Button>
          <WatchActionsMenu
            watch={watch}
            disabled={busy}
            onSettings={() => actions.edit(watch)}
            onMirrorOptions={() => actions.mirrorOptions(watch)}
            onDiscover={() => actions.discover(watch)}
            onToggleEnabled={() => actions.toggleEnabled(watch)}
            onStop={() => actions.stop(watch)}
          />
        </div>

        <div className="flex items-center gap-2">
          <div className="flex items-center border rounded-md">
            <Button
              variant="ghost"
              size="sm"
              asChild={!!destinationUrl}
              disabled={!destinationUrl}
              title={destinationTooltip}
              className="rounded-none rounded-l-md border-r"
            >
              {destinationUrl ? (
                <a href={destinationUrl} target="_blank" rel="noopener noreferrer">
                  <DestinationIcon
                    provider={destination.provider}
                    className="h-4 w-4 mr-2"
                  />
                  {destination.label}
                </a>
              ) : (
                <>
                  <DestinationIcon
                    provider={destination.provider}
                    className="h-4 w-4 mr-2"
                  />
                  {destination.label}
                </>
              )}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              asChild
              className="rounded-none rounded-r-md"
            >
              <a
                href={profileUrl}
                target="_blank"
                rel="noopener noreferrer"
                title={`View ${watch.login} on ${sourceLabel}`}
              >
                <SourceIcon className="h-4 w-4 mr-2" />
                {sourceLabel}
              </a>
            </Button>
          </div>
        </div>
      </div>
    </Card>
  );
}