import { useRef, useState } from "react";
import { CircleCheck, FileJson, LoaderCircle, TriangleAlert, Upload } from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { withBase } from "@/lib/base-path";
import type { SettingsImportSummary } from "@/lib/settings-import";

const IMPORT_API_PATH = withBase("/api/config/import");
const MAX_LISTED = 6;

/** The settings sections a file can hold, named under config.importSettings.sections. */
const SECTIONS = [
  "githubConfig",
  "giteaConfig",
  "include",
  "exclude",
  "scheduleConfig",
  "cleanupConfig",
  "notificationConfig",
] as const;

type Section = (typeof SECTIONS)[number];

const isSection = (value: string): value is Section => (SECTIONS as readonly string[]).includes(value);

/**
 * "giteaConfig.releaseLimit" → { section: "giteaConfig", fields: "release limit" }.
 * The field words come from the setting's name, so they stay English.
 */
function splitSettingPath(path: string): { section: string; fields: string } {
  const [section, ...rest] = path.split(".");
  const fields = rest
    .map((part) => part.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().replace(/\burl\b/, "address"))
    .join(", ");
  return { section, fields };
}

interface ImportResponse {
  success: boolean;
  applied?: boolean;
  summary?: SettingsImportSummary;
  message?: string;
  details?: string[];
  lock?: string;
}

async function postImport(body: Record<string, unknown>): Promise<{ status: number; data: ImportResponse }> {
  const response = await fetch(IMPORT_API_PATH, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await response.json().catch(() => ({ success: false }))) as ImportResponse;
  return { status: response.status, data };
}

function ChangeList({
  title,
  items,
  extra,
  tone = "muted",
}: {
  title: string;
  items: string[];
  extra?: string;
  tone?: "muted" | "amber";
}) {
  const t = useTranslations("config.importSettings");
  if (items.length === 0 && !extra) return null;
  const shown = items.slice(0, MAX_LISTED);
  const rest = items.length - shown.length;
  return (
    <div className="min-w-0 space-y-1">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-sm font-medium">{title}</span>
        <span
          className={`text-xs font-semibold tabular-nums ${tone === "amber" ? "text-amber-600 dark:text-amber-500" : "text-muted-foreground"}`}
        >
          {items.length}
        </span>
      </div>
      {shown.length > 0 && (
        <ul className="space-y-0.5 rounded-md border border-border bg-muted/30 px-3 py-2 text-[12px]">
          {shown.map((item, index) => (
            <li key={`${index}-${item}`} className="truncate" title={item}>
              {item}
            </li>
          ))}
          {rest > 0 && <li className="pt-1 text-muted-foreground">{t("andMore", { count: rest })}</li>}
        </ul>
      )}
      {extra && <p className="text-[12px] text-muted-foreground">{extra}</p>}
    </div>
  );
}

function rowLine(row: { name: string; changes: string[] }): string {
  return row.changes.length > 0 ? `${row.name}: ${row.changes.join(", ")}` : row.name;
}

function hasChanges(summary: SettingsImportSummary): boolean {
  return (
    summary.settings.length > 0 ||
    summary.sources.added.length > 0 ||
    summary.sources.updated.length > 0 ||
    summary.organizations.updated.length > 0 ||
    summary.repositories.updated.length > 0
  );
}

function SummaryView({ summary, applied }: { summary: SettingsImportSummary; applied: boolean }) {
  const t = useTranslations("config.importSettings");
  const unchanged = (count: number) => (count > 0 ? t("alreadyMatch", { count }) : undefined);
  /** "giteaConfig.releaseLimit" → "Destination and mirroring: release limit". */
  const describeSettingPath = (path: string) => {
    const { section, fields } = splitSettingPath(path);
    const label = isSection(section) ? t(`sections.${section}`) : section;
    return fields ? t("settingPath", { section: label, fields }) : label;
  };
  const sourceStatus = (enabled: boolean) =>
    applied ? (enabled ? "added" : "addedOff") : enabled ? "toAdd" : "toAddOff";
  const todo =
    summary.todo.length > 0 ? (
      <div className="space-y-1.5 rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2">
        <p className="text-sm font-medium">{applied ? t("leftToDo") : t("afterImport")}</p>
        <ul className="list-disc space-y-1 pl-4 text-[12px] text-muted-foreground">
          {summary.todo.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </div>
    ) : null;
  return (
    <div className="min-w-0 space-y-4">
      {/* Once imported, what is left to do matters more than what changed. */}
      {applied && todo}
      {!hasChanges(summary) && (
        <p className="text-sm text-muted-foreground">
          {applied ? t("nothingChanged") : t("alreadyMatches")}
        </p>
      )}
      <ChangeList title={t("settingsTitle")} items={summary.settings.map(describeSettingPath)} />
      <ChangeList
        title={t("sourcesTitle")}
        items={[
          ...summary.sources.added.map((s) =>
            t("sourceAdded", { name: s.name, status: sourceStatus(s.enabled) })
          ),
          ...summary.sources.updated.map(rowLine),
        ]}
        extra={unchanged(summary.sources.unchanged)}
      />
      <ChangeList
        title={t("organizationsTitle")}
        items={summary.organizations.updated.map(rowLine)}
        extra={unchanged(summary.organizations.unchanged)}
      />
      <ChangeList
        title={t("repositoriesTitle")}
        items={summary.repositories.updated.map(rowLine)}
        extra={unchanged(summary.repositories.unchanged)}
      />
      <ChangeList
        title={t("notFoundTitle")}
        items={[...summary.organizations.notFound, ...summary.repositories.notFound].map((row) => row.name)}
        tone="amber"
      />
      {!applied && todo}
      <ChangeList title={t("notImportedTitle")} items={summary.skipped} />
    </div>
  );
}

interface ImportSettingsDialogProps {
  /** Called after an import changed something, to reload the page's settings. */
  onImported: () => void | Promise<void>;
}

/**
 * Reads a settings file from "Export settings" back in (#587): pick the file,
 * see what would change, then apply it. The server does the work and the
 * checks; the dialog only shows the preview and the result.
 */
export function ImportSettingsDialog({ onImported }: ImportSettingsDialogProps) {
  const t = useTranslations("config.importSettings");
  const tc = useTranslations("common");
  const [open, setOpen] = useState(false);
  const [fileName, setFileName] = useState<string | null>(null);
  const [file, setFile] = useState<unknown>(null);
  const [summary, setSummary] = useState<SettingsImportSummary | null>(null);
  const [applied, setApplied] = useState(false);
  const [error, setError] = useState<{ message: string; details: string[] } | null>(null);
  const [loading, setLoading] = useState(false);
  const [confirmDestination, setConfirmDestination] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const reset = () => {
    setFileName(null);
    setFile(null);
    setSummary(null);
    setApplied(false);
    setError(null);
    setConfirmDestination(false);
    if (inputRef.current) inputRef.current.value = "";
  };

  const preview = async (picked: File) => {
    reset();
    setFileName(picked.name);
    let parsed: unknown;
    try {
      parsed = JSON.parse(await picked.text());
    } catch {
      setError({ message: t("notJson"), details: [] });
      return;
    }
    setFile(parsed);
    setLoading(true);
    try {
      const { data } = await postImport({ file: parsed });
      if (!data.success || !data.summary) {
        setError({ message: data.message || t("unreadable"), details: data.details ?? [] });
        return;
      }
      setSummary(data.summary);
    } catch {
      setError({ message: t("unreachable"), details: [] });
    } finally {
      setLoading(false);
    }
  };

  const apply = async () => {
    if (!file) return;
    setLoading(true);
    setError(null);
    try {
      const { status, data } = await postImport({
        file,
        apply: true,
        confirmDestinationChange: confirmDestination,
      });
      if (status === 409 && data.summary) {
        setSummary(data.summary);
        return;
      }
      if (!data.success || !data.summary) {
        setError({ message: data.message || t("importFailed"), details: data.details ?? [] });
        return;
      }
      setSummary(data.summary);
      setApplied(true);
      toast.success(t("importedToast"), {
        description: data.summary.todo.length > 0 ? t("importedToastLeftToDo") : undefined,
      });
      await onImported();
    } catch {
      setError({ message: t("unreachable"), details: [] });
    } finally {
      setLoading(false);
    }
  };

  const lock = summary?.destinationLock ?? null;
  const canApply = !!summary && !applied && hasChanges(summary) && (!lock || confirmDestination);

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        title={t("buttonTitle")}
        onClick={() => {
          reset();
          setOpen(true);
        }}
      >
        <Upload className="mr-2 h-4 w-4" />
        {t("title")}
      </Button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (loading) return;
          setOpen(next);
        }}
      >
        {/* Header and buttons stay in view; only the middle scrolls. */}
        <DialogContent className="flex max-h-[min(90vh,52rem)] flex-col sm:max-w-[520px]">
          <DialogHeader>
            <DialogTitle>{t("title")}</DialogTitle>
            <DialogDescription>{t("description")}</DialogDescription>
          </DialogHeader>

          <div className="-mx-6 min-h-0 flex-1 space-y-4 overflow-y-auto px-6">
            <input
              ref={inputRef}
              type="file"
              accept="application/json,.json"
              className="sr-only"
              id="import-settings-file"
              onChange={(event) => {
                const picked = event.target.files?.[0];
                if (picked) void preview(picked);
              }}
            />

            {!fileName && (
              <label
                htmlFor="import-settings-file"
                className="flex cursor-pointer flex-col items-center gap-2 rounded-lg border border-dashed border-muted-foreground/30 px-4 py-8 text-center text-sm text-muted-foreground transition-colors hover:border-foreground/30 hover:bg-muted/40"
              >
                <FileJson className="h-6 w-6" />
                <span>
                  <span className="font-medium text-foreground">{t("chooseFile")}</span>
                  {/* i18n-ignore */}
                  <span className="block text-[12px]">gitea-mirror-settings-….json</span>
                </span>
              </label>
            )}

            {fileName && (
              <div className="flex min-w-0 items-center justify-between gap-3 rounded-md border border-border px-3 py-2 text-sm">
                <span className="flex min-w-0 items-center gap-2">
                  <FileJson className="h-4 w-4 shrink-0 text-muted-foreground" />
                  <span className="truncate" title={fileName}>
                    {fileName}
                  </span>
                </span>
                {!applied && (
                  <Button
                    type="button"
                    variant="link"
                    size="sm"
                    className="h-auto shrink-0 p-0 text-xs"
                    disabled={loading}
                    onClick={() => inputRef.current?.click()}
                  >
                    {t("chooseAnother")}
                  </Button>
                )}
              </div>
            )}

            {loading && !summary && (
              <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
                <LoaderCircle className="h-4 w-4 animate-spin" />
                {t("reading")}
              </div>
            )}

            {error && (
              <div className="rounded-md border border-rose-500/30 bg-rose-500/5 px-3 py-2 text-sm text-rose-600 dark:text-rose-500">
                <p>{error.message}</p>
                {error.details.length > 0 && (
                  <ul className="mt-1 list-disc pl-4 font-mono text-[12px]">
                    {error.details.map((detail) => (
                      <li key={detail}>{detail}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {applied && (
              <p className="flex items-center gap-2 text-sm text-emerald-600 dark:text-emerald-500">
                <CircleCheck className="h-4 w-4" />
                {t("imported")}
              </p>
            )}

            {summary && <SummaryView summary={summary} applied={applied} />}

            {summary && lock && !applied && (
              <div className="space-y-2 rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2">
                <p className="flex items-start gap-2 text-sm">
                  <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-500" />
                  {lock}
                </p>
                <label className="flex cursor-pointer items-center gap-2 text-sm">
                  <Checkbox
                    checked={confirmDestination}
                    onCheckedChange={(checked) => setConfirmDestination(checked === true)}
                    disabled={loading}
                  />
                  {t("switchDestination")}
                </label>
              </div>
            )}
          </div>

          <DialogFooter>
            {applied ? (
              <Button type="button" onClick={() => setOpen(false)}>
                {tc("done")}
              </Button>
            ) : (
              <>
                <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={loading}>
                  {tc("cancel")}
                </Button>
                <Button type="button" onClick={() => void apply()} disabled={loading || !canApply}>
                  {loading && summary ? <LoaderCircle className="h-4 w-4 animate-spin" /> : null}
                  {tc("import")}
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
