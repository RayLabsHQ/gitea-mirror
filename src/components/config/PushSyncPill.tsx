import { forwardRef, useState, type ComponentProps, type ReactNode } from "react";
import { BookOpen, Check, Copy, Webhook } from "lucide-react";
import { useTranslations } from "use-intl";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  DrawerTrigger,
} from "@/components/ui/drawer";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { withBase } from "@/lib/base-path";
import { cn } from "@/lib/utils";

const SETUP_GUIDE_URL = "https://gitea-mirror.raylabs.io/docs/configuration/#sync-on-push";

/**
 * Sync on push, after the title of the Automatic Syncing card. It is set with
 * GITHUB_WEBHOOK_SECRET, so there is nothing to change here: the pill says
 * whether it is on and opens how to set it up, or the address to give GitHub.
 * A popover on wider screens, a sheet from the bottom on phones.
 */
export function PushSyncPill({ enabled }: { enabled: boolean }) {
  const t = useTranslations("config.automation.pushSync");
  const tCommon = useTranslations("common");
  const wide = useMediaQuery("(min-width: 640px)");
  const title = enabled ? t("titleOn") : t("label");
  const text = enabled
    ? t("on")
    : t.rich("off", { code: (chunks: ReactNode) => <code className="font-mono">{chunks}</code> });

  if (wide) {
    return (
      <Popover>
        <PopoverTrigger asChild>
          <Pill enabled={enabled} label={t("label")} />
        </PopoverTrigger>
        <PopoverContent align="start" className="w-80 space-y-3" onOpenAutoFocus={(event) => event.preventDefault()}>
          <div className="text-sm font-medium">{title}</div>
          <p className="text-xs leading-relaxed text-muted-foreground">{text}</p>
          {enabled && <AddressField copyLabel={t("copyAddress")} hint={t("otherAddress")} />}
          <a
            href={SETUP_GUIDE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-block text-xs font-medium underline underline-offset-4"
          >
            {t("setupGuide")}
          </a>
        </PopoverContent>
      </Popover>
    );
  }

  return (
    <Drawer>
      <DrawerTrigger asChild>
        <Pill enabled={enabled} label={t("label")} compact />
      </DrawerTrigger>
      <DrawerContent className="max-h-[85vh]">
        <DrawerHeader className="text-start">
          <DrawerTitle className="flex items-center gap-2 text-lg font-semibold">
            <Webhook className="h-5 w-5 text-muted-foreground" />
            {title}
          </DrawerTitle>
          <DrawerDescription className="text-start text-sm leading-relaxed text-muted-foreground">
            {text}
          </DrawerDescription>
        </DrawerHeader>
        {enabled && (
          <div className="px-4 pb-2">
            <AddressField copyLabel={t("copyAddress")} hint={t("otherAddress")} large />
          </div>
        )}
        <DrawerFooter className="gap-2 border-t px-4 pb-4 pt-3">
          <Button asChild variant="outline" className="h-11">
            <a href={SETUP_GUIDE_URL} target="_blank" rel="noopener noreferrer">
              <BookOpen className="me-2 h-4 w-4" />
              {t("setupGuide")}
            </a>
          </Button>
          <DrawerClose asChild>
            <Button variant="ghost" className="h-11">
              {tCommon("close")}
            </Button>
          </DrawerClose>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  );
}

/** The pill: a dot when on. On phones, and where two
 * cards share a narrow desktop, only the icon, with the dot on its corner. */
const Pill = forwardRef<HTMLButtonElement, ComponentProps<"button"> & { enabled: boolean; label: string; compact?: boolean }>(
  ({ enabled, label, compact, className, ...props }, ref) => (
    <button
      ref={ref}
      type="button"
      aria-label={label}
      className={cn(
        "relative inline-flex items-center gap-1.5 rounded-full bg-muted text-[11px] transition-colors hover:bg-muted/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        // The label gives way before the title does.
        compact ? "h-7 w-7 shrink-0 justify-center" : "min-w-7 shrink-[999] px-2.5 py-1 lg:max-xl:h-7 lg:max-xl:w-7 lg:max-xl:shrink-0 lg:max-xl:justify-center lg:max-xl:p-0",
        enabled ? "text-foreground" : "text-muted-foreground hover:text-foreground",
        className
      )}
      {...props}
    >
      {enabled && !compact && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-foreground lg:max-xl:hidden" />}
      <Webhook className={cn("h-3.5 w-3.5 shrink-0", enabled && !compact && "hidden lg:max-xl:block")} />
      {!compact && <span className="truncate lg:max-xl:hidden">{label}</span>}
      {enabled && (
        <span className={cn("absolute end-0.5 top-0.5 h-2 w-2 rounded-full border-2 border-card bg-foreground", !compact && "hidden lg:max-xl:block")} />
      )}
    </button>
  )
);

/** The address GitHub posts pushes to, as this browser reaches the app. */
function AddressField({ copyLabel, hint, large }: { copyLabel: string; hint: string; large?: boolean }) {
  const [copied, setCopied] = useState(false);
  const address =
    typeof window === "undefined"
      ? withBase("/api/webhooks/github")
      : `${window.location.origin}${withBase("/api/webhooks/github")}`;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(address);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // No clipboard (plain http): the field is read-only and selectable.
    }
  };

  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-2">
        <Input
          readOnly
          value={address}
          onFocus={(event) => event.currentTarget.select()}
          className={cn("font-mono text-xs", large ? "h-10" : "h-8")}
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={large ? "h-10 w-10" : "h-8"}
          onClick={copy}
          aria-label={copyLabel}
          title={copyLabel}
        >
          {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
        </Button>
      </div>
      <p className="text-[11px] text-muted-foreground">{hint}</p>
    </div>
  );
}
