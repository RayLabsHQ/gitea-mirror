import { useEffect, useState } from "react";
import { Bug, CircleCheck } from "lucide-react";
import { useTranslations } from "use-intl";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { apiRequest, cn, showErrorToast } from "@/lib/utils";
import { headerControl, useMenuFocusReturn } from "@/components/layout/header-controls";
import type { LogLevel, LogLevelStatus } from "@/lib/log-level";

const LEVELS: LogLevel[] = ["debug", "info", "warn", "error"];

/** The level's color, as the server log colors its label; debug is blue here, not dim. */
const LEVEL_TEXT: Record<LogLevel, string> = {
  debug: "text-sky-500 dark:text-sky-400",
  info: "text-emerald-600 dark:text-emerald-400",
  warn: "text-amber-500 dark:text-amber-400",
  error: "text-red-500 dark:text-red-400",
};
const LEVEL_DOT: Record<LogLevel, string> = {
  debug: "bg-sky-500 dark:bg-sky-400",
  info: "bg-emerald-600 dark:bg-emerald-400",
  warn: "bg-amber-500 dark:bg-amber-400",
  error: "bg-red-500 dark:bg-red-400",
};

/**
 * The server log's level, in the header on the Configuration page where Live
 * does not show (#717). The bug takes the level's color. A level picked here
 * applies to the whole server until it restarts; LOG_LEVEL decides after that.
 */
export function LogLevelMenu() {
  const t = useTranslations("logLevel");
  const focusReturn = useMenuFocusReturn();
  const [status, setStatus] = useState<LogLevelStatus | null>(null);

  const load = async () => {
    try {
      setStatus(await apiRequest<LogLevelStatus>("/log-level"));
    } catch {
      // The bug stays grey; picking a level still works and reports its own error.
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const choose = async (level: LogLevel | null) => {
    if (status && level === status.chosen) return;
    try {
      const next = await apiRequest<LogLevelStatus>("/log-level", { method: "POST", data: { level } });
      setStatus(next);
      toast.success(level ? t("changed", { level: t(level) }) : t("reset", { level: t(next.level) }));
    } catch (error) {
      showErrorToast(error, toast);
    }
  };

  const level = status?.level;
  const label = level ? t("trigger", { level: t(level) }) : t("label");

  return (
    <DropdownMenu onOpenChange={(open) => open && void load()}>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" className={headerControl} title={label} {...focusReturn.trigger}>
          <Bug className={cn("h-4 w-4", level && LEVEL_TEXT[level])} />
          <span className="sr-only">{label}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64 p-1.5" {...focusReturn.content}>
        <DropdownMenuLabel className="text-[11px] font-semibold uppercase tracking-widest text-muted-foreground">
          {t("label")}
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        {LEVELS.map((option) => {
          const selected = status?.chosen === option;
          return (
            <DropdownMenuItem
              key={option}
              onClick={() => void choose(option)}
              className={cn("gap-2.5 rounded-lg px-2.5 py-2.5", selected && "bg-muted/60")}
            >
              <span className={cn("size-2 shrink-0 rounded-full", LEVEL_DOT[option])} />
              <span className={cn("flex-1 text-[13px] leading-none", selected && "font-semibold")}>{t(option)}</span>
              <span className="truncate text-xs leading-none text-muted-foreground">{t(`${option}Hint`)}</span>
              <CircleCheck className={cn("h-4 w-4 text-foreground", selected ? "opacity-100" : "opacity-0")} />
            </DropdownMenuItem>
          );
        })}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onClick={() => void choose(null)}
          className={cn("gap-2.5 rounded-lg px-2.5 py-2.5", status?.chosen === null && "bg-muted/60")}
        >
          <span className={cn("flex-1 text-[13px] leading-none", status?.chosen === null && "font-semibold")}>
            {t("useEnv")}
          </span>
          {status && (
            <span className="text-xs leading-none text-muted-foreground">
              {status.startup.mode === "auto" ? t("auto") : status.startup.mode}
            </span>
          )}
          <CircleCheck className={cn("h-4 w-4 text-foreground", status?.chosen === null ? "opacity-100" : "opacity-0")} />
        </DropdownMenuItem>
        <p className="px-2.5 pb-1.5 pt-2 text-xs leading-snug text-muted-foreground">{t("note")}</p>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
