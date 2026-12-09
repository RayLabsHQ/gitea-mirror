import * as React from "react";
import { Moon, Sun, Monitor } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useI18n } from "@/hooks/useI18n";
import type { MessageKey } from "@/lib/i18n";

type ThemePreference = "light" | "dark" | "system";

const OPTIONS: { value: ThemePreference; labelKey: MessageKey; icon: typeof Sun }[] = [
  { value: "light", labelKey: "theme.light", icon: Sun },
  { value: "dark", labelKey: "theme.dark", icon: Moon },
  { value: "system", labelKey: "theme.system", icon: Monitor },
];

function resolveIsDark(preference: ThemePreference): boolean {
  if (preference === "system") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  }
  return preference === "dark";
}

/** Icon-only segmented theme control for the sidebar. Persists the raw
 *  preference (including "system") so it survives reloads. */
export function ThemeSwitcher({ className }: { className?: string }) {
  const [preference, setPreference] = React.useState<ThemePreference>("system");
  const { t } = useI18n();

  React.useEffect(() => {
    const stored = localStorage.getItem("theme");
    if (stored === "light" || stored === "dark" || stored === "system") {
      setPreference(stored);
    }
  }, []);

  React.useEffect(() => {
    document.documentElement.classList[
      resolveIsDark(preference) ? "add" : "remove"
    ]("dark");

    if (preference !== "system") return;
    // Follow OS changes live while "system" is selected.
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () =>
      document.documentElement.classList[media.matches ? "add" : "remove"]("dark");
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, [preference]);

  const select = (value: ThemePreference) => {
    setPreference(value);
    localStorage.setItem("theme", value);
  };

  return (
    <div
      className={cn("flex gap-0.5 rounded-lg bg-muted p-0.5", className)}
      role="radiogroup"
      aria-label={t("theme.title")}
    >
      <TooltipProvider>
        {OPTIONS.map((option) => {
          const Icon = option.icon;
          const active = preference === option.value;
          const label = t(option.labelKey);
          return (
            <Tooltip key={option.value} delayDuration={300}>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  role="radio"
                  aria-checked={active}
                  aria-label={label}
                  onClick={() => select(option.value)}
                  className={cn(
                    "flex h-6.5 w-7.5 items-center justify-center rounded-md transition-colors",
                    active
                      ? "bg-background text-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  <Icon className="h-3.5 w-3.5" />
                </button>
              </TooltipTrigger>
              <TooltipContent side="top">{label}</TooltipContent>
            </Tooltip>
          );
        })}
      </TooltipProvider>
    </div>
  );
}
