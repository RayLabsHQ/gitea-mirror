import { CircleCheck, Languages } from "lucide-react";
import { useLocale, useTranslations } from "use-intl";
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
import { headerControl, useMenuFocusReturn } from "@/components/layout/header-controls";
import { LOCALES, LOCALE_NAMES } from "./config";
import { switchLocale } from "./LanguageSelect";

/** The language menu in the header, beside the clock. */
export function LanguageMenu() {
  const locale = useLocale();
  const t = useTranslations("language");
  const focusReturn = useMenuFocusReturn();

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" className={headerControl} title={t("label")} {...focusReturn.trigger}>
          <Languages className="h-4 w-4" />
          <span className="sr-only">{t("label")}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56 p-1.5" {...focusReturn.content}>
        <DropdownMenuLabel className="text-[11px] font-semibold uppercase tracking-widest text-muted-foreground">
          {t("label")}
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        {LOCALES.map((option) => {
          const selected = option === locale;
          return (
            <DropdownMenuItem
              key={option}
              lang={option}
              onClick={() => switchLocale(option, locale)}
              className={cn("gap-2.5 rounded-lg px-2.5 py-2.5", selected && "bg-muted/60")}
            >
              <span className={cn("flex-1 text-[13px] leading-none", selected && "font-semibold")}>
                {LOCALE_NAMES[option]}
              </span>
              <CircleCheck
                className={cn("h-4 w-4 text-foreground", selected ? "opacity-100" : "opacity-0")}
              />
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
