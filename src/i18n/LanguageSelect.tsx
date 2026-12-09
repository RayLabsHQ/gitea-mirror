import { Languages } from "lucide-react";
import { useLocale, useTranslations } from "use-intl";
import { cn } from "@/lib/utils";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { LOCALES, LOCALE_NAMES, isLocale, localeCookie } from "./config";

/**
 * Picks the interface language. The choice is a cookie, so the server
 * renders the next page in it from the first byte; the page reloads to apply it.
 */
export function LanguageSelect({ className }: { className?: string }) {
  const locale = useLocale();
  const t = useTranslations("language");

  const choose = (next: string) => {
    if (!isLocale(next) || next === locale) return;
    document.cookie = localeCookie(next);
    window.location.reload();
  };

  return (
    <Select value={locale} onValueChange={choose}>
      <SelectTrigger
        aria-label={t("label")}
        className={cn("h-7 w-auto gap-1.5 px-2 text-xs", className)}
      >
        <Languages aria-hidden="true" className="h-3.5 w-3.5 text-muted-foreground" />
        <SelectValue />
      </SelectTrigger>
      <SelectContent align="end">
        {LOCALES.map((option) => (
          <SelectItem key={option} value={option} lang={option} className="text-xs">
            {LOCALE_NAMES[option]}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
