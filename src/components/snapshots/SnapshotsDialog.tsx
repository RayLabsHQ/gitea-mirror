import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArchiveRestore, History, LoaderCircle, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from "@/components/ui/drawer";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { withBase } from "@/lib/base-path";
import type { SnapshotDeletion, SnapshotListItem } from "@/lib/snapshots";
import { apiRequest } from "@/lib/utils";
import { formatBytes } from "@/lib/utils/format-bytes";
import { formatDateTime } from "@/lib/utils/time-format";

/** The repository whose snapshots to show; null shows every snapshot. */
export interface SnapshotsFor {
  id: string;
  fullName: string;
}

type ListState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; supported: boolean; destination: string; snapshots: SnapshotListItem[] };

/** The error text an API answer carries, from apiRequest's message (the body). */
function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  try {
    const parsed = JSON.parse(message);
    if (parsed && typeof parsed.error === "string") return parsed.error;
  } catch {
    // Not JSON: the message itself.
  }
  return message;
}

/**
 * Snapshots force-push protection took, and restoring one into a new
 * repository (#810). A dialog on wider screens, a sheet from the bottom on
 * phones. Opened from a repository's menu for its snapshots, or from the
 * protection card for all of them, which also reaches repositories no
 * longer in gitea-mirror.
 */
export function SnapshotsDialog({
  open,
  onOpenChange,
  repository,
  largestFirst = false,
  onDeleted,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  repository: SnapshotsFor | null;
  /** The repositories whose snapshots take the most space first, for the Storage page. */
  largestFirst?: boolean;
  onDeleted?: () => void;
}) {
  const t = useTranslations("snapshots");
  const tCommon = useTranslations("common");
  const wide = useMediaQuery("(min-width: 640px)");
  const [list, setList] = useState<ListState>({ kind: "loading" });
  const [restoring, setRestoring] = useState<SnapshotListItem | null>(null);
  const [deleting, setDeleting] = useState<SnapshotListItem[] | null>(null);
  const repositoryId = repository?.id ?? null;

  // Only the newest request may fill the list: a slow answer for the repository
  // opened before would show its snapshots under this one's name.
  const latestLoad = useRef(0);
  const load = useCallback(async () => {
    const thisLoad = ++latestLoad.current;
    const show = (state: ListState) => {
      if (thisLoad === latestLoad.current) setList(state);
    };
    show({ kind: "loading" });
    try {
      const query = repositoryId ? `?repositoryId=${encodeURIComponent(repositoryId)}` : "";
      const result = await apiRequest<{ supported: boolean; destination?: string; snapshots: SnapshotListItem[] }>(
        `/snapshots${query}`
      );
      show({
        kind: "ready",
        supported: result.supported,
        destination: result.destination ?? "",
        snapshots: result.snapshots ?? [],
      });
    } catch (error) {
      show({ kind: "error", message: errorText(error) });
    }
  }, [repositoryId]);

  useEffect(() => {
    if (open) {
      setRestoring(null);
      setDeleting(null);
      void load();
    }
  }, [open, load]);

  const title = restoring
    ? t("restoreTitle")
    : deleting
      ? t("deleteTitle", { count: deleting.length })
      : repository
      ? t("titleFor", { name: repository.fullName })
      : t("titleAll");
  const description = restoring
    ? t("restoreDescription", {
        location: `${restoring.owner}/${restoring.name}`,
        date: formatDateTime(restoring.createdAt),
      })
    : deleting
      ? deleting.length === 1
        ? t("restoreDescription", { location: snapshotOf(deleting[0]), date: formatDateTime(deleting[0].createdAt) })
        : t("deleteDescription", { count: deleting.length, name: snapshotOf(deleting[0]) })
      : repository
      ? t("descriptionFor")
      : t("descriptionAll");

  const body = restoring ? (
    <RestoreForm
      snapshot={restoring}
      destination={list.kind === "ready" ? list.destination : ""}
      large={!wide}
      onBack={() => setRestoring(null)}
      onStarted={() => onOpenChange(false)}
    />
  ) : deleting ? (
    <DeleteForm
      snapshots={deleting}
      large={!wide}
      onBack={() => setDeleting(null)}
      onDeleted={(ids) => {
        // Taken out of the list in place, so it does not load again and jump to the top.
        const gone = new Set(ids);
        setList((current) =>
          current.kind === "ready"
            ? { ...current, snapshots: current.snapshots.filter((snapshot) => !gone.has(snapshot.id)) }
            : current
        );
        setDeleting(null);
        onDeleted?.();
      }}
    />
  ) : (
    <SnapshotList
      state={list}
      grouped={!repository}
      largestFirst={largestFirst}
      large={!wide}
      onRestore={setRestoring}
      onDelete={setDeleting}
      onRetry={load}
    />
  );

  if (wide) {
    return (
      <Dialog open={open} onOpenChange={onOpenChange}>
        {/* The header stays in view; the rest scrolls when the window is short. */}
        <DialogContent className="flex max-h-[min(90vh,52rem)] flex-col sm:max-w-[600px]">
          <DialogHeader className="min-w-0">
            <DialogTitle className="flex min-w-0 items-center gap-2 pe-6">
              <History className="h-4 w-4 shrink-0 text-muted-foreground" />
              <span className="truncate">{title}</span>
            </DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          <div className="-mx-6 min-h-0 min-w-0 flex-1 overflow-y-auto px-6 py-1">{body}</div>
        </DialogContent>
      </Dialog>
    );
  }
  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent className="max-h-[85vh]">
        <DrawerHeader className="text-start">
          <DrawerTitle className="flex min-w-0 items-center gap-2 text-lg font-semibold">
            <History className="h-5 w-5 shrink-0 text-muted-foreground" />
            <span className="truncate">{title}</span>
          </DrawerTitle>
          <DrawerDescription className="text-start text-sm leading-relaxed text-muted-foreground">
            {description}
          </DrawerDescription>
        </DrawerHeader>
        <div className="min-h-0 overflow-y-auto px-4 pb-4">
          {body}
          {!restoring && !deleting && (
            <Button variant="ghost" className="mt-3 h-11 w-full" onClick={() => onOpenChange(false)}>
              {tCommon("close")}
            </Button>
          )}
        </div>
      </DrawerContent>
    </Drawer>
  );
}

/** The repository a snapshot is of, by its name now if it still exists. */
function snapshotOf(snapshot: SnapshotListItem): string {
  return snapshot.repository?.fullName ?? snapshot.repositoryName ?? `${snapshot.owner}/${snapshot.name}`;
}

function totalSize(snapshots: SnapshotListItem[]): number {
  return snapshots.reduce((sum, { size }) => sum + size, 0);
}

export function SnapshotList({
  state,
  grouped,
  largestFirst = false,
  large,
  onRestore,
  onDelete,
  onRetry,
}: {
  state: ListState;
  grouped: boolean;
  largestFirst?: boolean;
  large: boolean;
  onRestore: (snapshot: SnapshotListItem) => void;
  onDelete: (snapshots: SnapshotListItem[]) => void;
  onRetry: () => void;
}) {
  const t = useTranslations("snapshots");
  const tCommon = useTranslations("common");

  // Newest first within each repository, repositories by their newest or by size.
  const groups = useMemo(() => {
    if (state.kind !== "ready") return [];
    const byKey = new Map<string, { title: string; removed: boolean; snapshots: SnapshotListItem[] }>();
    for (const snapshot of state.snapshots) {
      const key = snapshot.repository?.id ?? snapshot.repositoryId ?? `${snapshot.owner}/${snapshot.name}`;
      const group = byKey.get(key) ?? {
        title: snapshotOf(snapshot),
        removed: snapshot.removed,
        snapshots: [],
      };
      group.snapshots.push(snapshot);
      byKey.set(key, group);
    }
    const groups = [...byKey.values()];
    return largestFirst ? groups.sort((a, b) => totalSize(b.snapshots) - totalSize(a.snapshots)) : groups;
  }, [state, largestFirst]);

  if (state.kind === "loading") {
    return (
      <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
        <LoaderCircle className="h-4 w-4 animate-spin" />
        {tCommon("loading")}
      </div>
    );
  }
  if (state.kind === "error") {
    return (
      <div className="space-y-3 py-4">
        <p className="text-sm text-destructive">{state.message}</p>
        <Button variant="outline" size="sm" onClick={onRetry}>
          {tCommon("retry")}
        </Button>
      </div>
    );
  }
  if (!state.supported) {
    return <p className="py-4 text-sm text-muted-foreground">{t("unsupported")}</p>;
  }
  if (state.snapshots.length === 0) {
    return (
      <div className="space-y-1.5 rounded-md border border-dashed px-4 py-6 text-sm">
        <p className="font-medium">{grouped ? t("emptyAll") : t("emptyFor")}</p>
        <p className="text-muted-foreground">{t("emptyHelp")}</p>
      </div>
    );
  }

  const items = (snapshots: SnapshotListItem[]) => (
    <ul className="divide-y rounded-md border">
      {snapshots.map((snapshot) => (
        <SnapshotItem key={snapshot.id} snapshot={snapshot} large={large} onRestore={onRestore} onDelete={onDelete} />
      ))}
    </ul>
  );

  return (
    <div className="space-y-4">
      {grouped
        ? groups.map((group) => (
            <section key={`${group.title}-${group.snapshots[0].id}`} className="space-y-1.5">
              <h3 className="flex min-w-0 items-center gap-2 text-sm font-medium">
                <span className="truncate">{group.title}</span>
                {group.removed && (
                  <Badge variant="outline" className="h-5 shrink-0 text-[11px] font-normal text-muted-foreground">
                    {t("removed")}
                  </Badge>
                )}
                {group.snapshots.length > 1 && (
                  <span className="ms-auto flex shrink-0 items-center gap-1 font-normal text-muted-foreground">
                    <span className="text-xs tabular-nums">{formatBytes(totalSize(group.snapshots))}</span>
                    <Button
                      variant="ghost"
                      size="sm"
                      className={large ? "h-9 px-2 text-xs" : "h-7 px-2 text-xs"}
                      onClick={() => onDelete(group.snapshots)}
                    >
                      {t("deleteAll")}
                    </Button>
                  </span>
                )}
              </h3>
              {items(group.snapshots)}
            </section>
          ))
        : items(state.snapshots)}
    </div>
  );
}

function SnapshotItem({
  snapshot,
  large,
  onRestore,
  onDelete,
}: {
  snapshot: SnapshotListItem;
  large: boolean;
  onRestore: (snapshot: SnapshotListItem) => void;
  onDelete: (snapshots: SnapshotListItem[]) => void;
}) {
  const t = useTranslations("snapshots");
  const facts = snapshot.readable
    ? [formatBytes(snapshot.size), t("branches", { count: snapshot.branchCount }), t("tags", { count: snapshot.tagCount })].join(" · ")
    : t("unreadable");
  return (
    <li className="flex items-center gap-3 px-3 py-2.5">
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium">
          <span>{formatDateTime(snapshot.createdAt)}</span>
          {snapshot.reason && (
            // Long in some languages: on a phone it wraps before the button.
            <Badge variant="secondary" className="min-h-5 shrink text-[11px] font-normal whitespace-normal">
              {t(`reason.${snapshot.reason}`)}
            </Badge>
          )}
        </div>
        <p className="text-xs text-muted-foreground">{facts}</p>
      </div>
      <Button
        variant="outline"
        size="sm"
        className={large ? "h-10 shrink-0" : "h-8 shrink-0"}
        disabled={!snapshot.readable || snapshot.branchCount === 0}
        onClick={() => onRestore(snapshot)}
      >
        <ArchiveRestore className="me-1.5 h-3.5 w-3.5" />
        {t("restore")}
      </Button>
      <Button
        variant="ghost"
        size="icon"
        className={`-ms-2 shrink-0 text-muted-foreground hover:text-destructive ${large ? "size-10" : "size-8"}`}
        title={t("delete")}
        aria-label={t("delete")}
        onClick={() => onDelete([snapshot])}
      >
        <Trash2 className="h-4 w-4" />
      </Button>
    </li>
  );
}

/** "<name>-restored-<date>", within the 100 characters a repository name can have. */
function suggestedName(snapshot: SnapshotListItem): string {
  const suffix = `-restored-${snapshot.createdAt.slice(0, 10)}`;
  return `${snapshot.name.slice(0, 100 - suffix.length)}${suffix}`;
}

function RestoreForm({
  snapshot,
  destination,
  large,
  onBack,
  onStarted,
}: {
  snapshot: SnapshotListItem;
  /** The server the new repository goes to. */
  destination: string;
  large: boolean;
  onBack: () => void;
  onStarted: () => void;
}) {
  const t = useTranslations("snapshots");
  const tCommon = useTranslations("common");
  const location = snapshot.repository?.location ?? `${snapshot.owner}/${snapshot.name}`;
  const [owner, setOwner] = useState(location.split("/")[0] ?? snapshot.owner);
  const [name, setName] = useState(() => suggestedName(snapshot));
  const [branch, setBranch] = useState(snapshot.defaultBranch ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const needsBranch = !snapshot.defaultBranch;
  const ready = owner.trim() !== "" && name.trim() !== "" && (!needsBranch || branch !== "");

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const started = await apiRequest<{ owner: string; name: string; url: string }>("/snapshots/restore", {
        method: "POST",
        data: {
          snapshotId: snapshot.id,
          owner: owner.trim(),
          name: name.trim(),
          defaultBranch: needsBranch ? branch : null,
        },
      });
      toast.success(t("started", { location: `${started.owner}/${started.name}` }), {
        description: t("startedHelp"),
        action: { label: t("openActivity"), onClick: () => window.location.assign(withBase("/activity")) },
      });
      onStarted();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const field = (id: string, label: string, control: ReactNode) => (
    <div className="space-y-1.5">
      <Label htmlFor={id} className="text-xs font-medium text-muted-foreground">
        {label}
      </Label>
      {control}
    </div>
  );
  const inputClass = large ? "h-11" : undefined;

  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready && !busy) void submit();
      }}
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {field(
          "restore-owner",
          t("owner"),
          <Input id="restore-owner" value={owner} onChange={(e) => setOwner(e.target.value)} disabled={busy} className={inputClass} autoComplete="off" />
        )}
        {field(
          "restore-name",
          t("name"),
          <Input id="restore-name" value={name} onChange={(e) => setName(e.target.value)} disabled={busy} className={inputClass} autoComplete="off" />
        )}
      </div>
      {needsBranch &&
        field(
          "restore-branch",
          t("defaultBranch"),
          <>
            <Select value={branch} onValueChange={setBranch} disabled={busy}>
              <SelectTrigger id="restore-branch" className={large ? "h-11 w-full" : "w-full"}>
                <SelectValue placeholder={t("pickBranch")} />
              </SelectTrigger>
              <SelectContent>
                {snapshot.defaultBranchChoices.map((choice) => (
                  <SelectItem key={choice} value={choice}>
                    {choice}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-[11px] text-muted-foreground/80">{t("pickBranchHelp")}</p>
          </>
        )}
      <p className="rounded-md bg-muted/50 px-3 py-2 text-xs leading-relaxed text-muted-foreground">{t("restoreNote", { host: destination })}</p>
      {error && <p className="text-sm text-destructive">{error}</p>}
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="ghost" className={large ? "h-11" : undefined} onClick={onBack} disabled={busy}>
          {tCommon("back")}
        </Button>
        <Button type="submit" className={large ? "h-11" : undefined} disabled={!ready || busy}>
          {busy ? <LoaderCircle className="me-1.5 h-4 w-4 animate-spin" /> : <ArchiveRestore className="me-1.5 h-4 w-4" />}
          {t("restoreAction")}
        </Button>
      </div>
    </form>
  );
}

function DeleteForm({
  snapshots,
  large,
  onBack,
  onDeleted,
}: {
  snapshots: SnapshotListItem[];
  large: boolean;
  onBack: () => void;
  onDeleted: (ids: string[]) => void;
}) {
  const t = useTranslations("snapshots");
  const tCommon = useTranslations("common");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const { deletedIds, freed, failed } = await apiRequest<SnapshotDeletion>("/snapshots", {
        method: "DELETE",
        data: { snapshotIds: snapshots.map(({ id }) => id) },
      });
      if (failed > 0) toast.error(t("deleteFailed", { count: failed }));
      else toast.success(t("deleted", { count: deletedIds.length, size: formatBytes(freed) }));
      onDeleted(deletedIds);
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <p className="rounded-md bg-muted/50 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
        {t("deleteNote", { size: formatBytes(totalSize(snapshots)) })}
        {snapshots[0].removed && ` ${t("deleteRemovedNote")}`}
      </p>
      {error && <p className="text-sm text-destructive">{error}</p>}
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="ghost" className={large ? "h-11" : undefined} onClick={onBack} disabled={busy}>
          {tCommon("back")}
        </Button>
        <Button
          type="button"
          variant="destructive"
          className={large ? "h-11" : undefined}
          onClick={() => void submit()}
          disabled={busy}
        >
          {busy ? <LoaderCircle className="me-1.5 h-4 w-4 animate-spin" /> : <Trash2 className="me-1.5 h-4 w-4" />}
          {t("delete")}
        </Button>
      </div>
    </div>
  );
}

/** The button that opens every snapshot, for the protection card. */
export function BrowseSnapshotsButton() {
  const t = useTranslations("snapshots");
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="button" variant="outline" size="sm" className="h-8 gap-1.5 text-xs" onClick={() => setOpen(true)}>
        <History className="h-3.5 w-3.5" />
        {t("browse")}
      </Button>
      <SnapshotsDialog open={open} onOpenChange={setOpen} repository={null} />
    </>
  );
}
