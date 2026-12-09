import { CircleCheck, Languages } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { useI18n } from "@/hooks/useI18n";

interface LanguageSwitcherProps {
  className?: string;
  size?: "sm" | "lg";
}

export function LanguageSwitcher({ className, size = "lg" }: LanguageSwitcherProps) {
  const { locale, setLocale, t, locales, localeLabels } = useI18n();
  const activeMeta = localeLabels[locale];

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="outline"
          size={size}
          className={cn("gap-2 px-3", className)}
          title={t("language.title")}
          aria-label={t("language.toggle")}
        >
          <Languages className="h-[1.1rem] w-[1.1rem]" />
          <span className="text-xs font-medium text-muted-foreground hidden sm:inline">
            {activeMeta.short}
          </span>
          <span className="sr-only">{t("language.toggle")}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48 p-1.5">
        <DropdownMenuLabel className="text-[11px] font-semibold uppercase tracking-widest text-muted-foreground">
          {t("language.title")}
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        {locales.map((code) => {
          const meta = localeLabels[code];
          const selected = locale === code;
          return (
            <DropdownMenuItem
              key={code}
              onClick={() => setLocale(code)}
              className={cn(
                "gap-2.5 rounded-lg px-2.5 py-2 cursor-pointer",
                selected && "bg-muted/60"
              )}
            >
              <span
                className={cn(
                  "flex-1 text-[13px] leading-none",
                  selected && "font-semibold"
                )}
              >
                {meta.native}
              </span>
              <CircleCheck
                className={cn(
                  "h-4 w-4 text-foreground",
                  selected ? "opacity-100" : "opacity-0"
                )}
              />
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
