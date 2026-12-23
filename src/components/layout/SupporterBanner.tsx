import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ExternalLink, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import { formatLocale } from "@/i18n/format-locale";
import { usePageInFocus } from "@/hooks/usePageInFocus";
import { withBase } from "@/lib/base-path";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SidebarLink } from "./SidebarLink";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";

/** The $25 one-time tier on GitHub Sponsors. */
export const SPONSOR_TIER_URL = "https://github.com/sponsors/arunavo4/sponsorships?tier_id=691941";
/** Every tier, for any other amount, and a sponsor's own sponsorship. */
export const SPONSORS_URL = "https://github.com/sponsors/arunavo4";

export interface SupporterState {
  /** Whether this account should see the banner now. */
  banner: boolean;
  /** "Not now" was picked: a link takes the banner's place. */
  minimized?: boolean;
  /** The first time the banner is due, ask GitHub once before showing it. */
  quietCheck?: boolean;
  /** Set once the account is a supporter; login is null when it said so with no token to check. */
  supporter: { login: string | null; since: string } | null;
  /** Whether a GitHub token is saved to check with. */
  canCheck: boolean;
  /** Client only: the quiet check just found a sponsorship, so say thank you once. */
  welcome?: boolean;
}

type CheckResult =
  | { result: "found"; login: string }
  | { result: "not-found"; login: string | null }
  | { result: "error" }
  | { result: "skipped" };

// One copy of the state for the banner and the supporter mark by the version.
let state: SupporterState | null = null;
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();
const setState = (next: SupporterState | null) => {
  state = next;
  listeners.forEach((listener) => listener());
};

async function post<T>(body: Record<string, unknown>): Promise<T | null> {
  try {
    const response = await fetch(withBase("/api/supporter"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return response.ok ? ((await response.json()) as T) : null;
  } catch {
    return null;
  }
}

async function loadState() {
  const response = await fetch(withBase("/api/supporter"));
  const data: SupporterState | null = response.ok ? await response.json() : null;
  if (!data?.quietCheck) return setState(data);
  // A past sponsor is thanked instead of asked; anyone else gets the banner.
  const result = await post<CheckResult>({ action: "check", quiet: true });
  if (result?.result === "found") welcome(data, result.login);
  else setState({ ...data, banner: true, quietCheck: false });
}

/** A sponsorship nobody asked the app to look for: say thank you. */
function welcome(before: SupporterState, login: string) {
  setState({
    ...before,
    banner: false,
    quietCheck: false,
    supporter: { login, since: new Date().toISOString() },
    welcome: true,
  });
}

/** GitHub can take a minute to list a new sponsorship. */
const SECOND_LOOK_MS = 60_000;

let secondLook: ReturnType<typeof setTimeout> | undefined;

/** Look for a sponsorship without saying so; true when there is one. */
async function lookForSponsorship(): Promise<boolean> {
  if (!state?.canCheck || state.supporter) return false;
  const result = await post<CheckResult>({ action: "check" });
  if (result?.result !== "found" || !state || state.supporter) return false;
  welcome(state, result.login);
  return true;
}

/** Take their word for it: the banner and its link go away for good. */
async function hideForGood() {
  if (state) {
    setState({ ...state, banner: false, supporter: { login: null, since: new Date().toISOString() } });
  }
  await post({ action: "hide" });
}

function load() {
  loading ??= loadState().catch(() => {});
  return loading;
}

export function useSupporter(): SupporterState | null {
  useEffect(() => {
    void load();
  }, []);
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => state,
    () => null,
  );
}

async function snooze() {
  if (state) setState({ ...state, banner: false, minimized: true });
  await post({ action: "snooze" });
}

/**
 * GitHub's sponsor heart, the Octicons heart-16 (MIT License, Copyright
 * GitHub Inc., https://github.com/primer/octicons), so it matches the
 * Sponsor button on GitHub. Color it with text-sponsors.
 */
export function SponsorHeart({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" className={cn("size-4 shrink-0", className)}>
      <path d="m8 14.25.345.666a.75.75 0 0 1-.69 0l-.008-.004-.018-.01a7.152 7.152 0 0 1-.31-.17 22.055 22.055 0 0 1-3.434-2.414C2.045 10.731 0 8.35 0 5.5 0 2.836 2.086 1 4.25 1 5.797 1 7.153 1.802 8 3.02 8.847 1.802 10.203 1 11.75 1 13.914 1 16 2.836 16 5.5c0 2.85-2.045 5.231-3.885 6.818a22.066 22.066 0 0 1-3.744 2.584l-.018.01-.006.003h-.002ZM4.25 2.5c-1.336 0-2.75 1.164-2.75 3 0 2.15 1.58 4.144 3.365 5.682A20.58 20.58 0 0 0 8 13.393a20.58 20.58 0 0 0 3.135-2.211C12.92 9.644 14.5 7.65 14.5 5.5c0-1.836-1.414-3-2.75-3-1.373 0-2.609.986-3.029 2.456a.749.749 0 0 1-1.442 0C6.859 3.486 5.623 2.5 4.25 2.5Z" />
    </svg>
  );
}

/**
 * Asks for a sponsorship, above the documentation link in the sidebar.
 * Nothing in the app depends on it: "Not now" turns it into a link for good,
 * and a sponsorship found on GitHub removes both, per account.
 */
export function SupporterBanner({ isCollapsed }: { isCollapsed: boolean }) {
  const t = useTranslations("supporter");
  const supporter = useSupporter();
  const [dialog, setDialog] = useState<"intro" | "check" | null>(null);
  const inFocus = usePageInFocus();
  const visitedSponsors = useRef(false);

  const sponsored = async () => {
    if (!supporter?.canCheck) {
      // Nothing to check with.
      setDialog(null);
      await hideForGood();
      toast.success(t("hiddenUnchecked"));
      return;
    }
    setDialog("check");
  };

  useEffect(() => {
    if (!inFocus || !visitedSponsors.current) return;
    visitedSponsors.current = false;
    void lookForSponsorship().then((found) => {
      if (found) return;
      // Only someone who was just on the sponsors page is asked.
      const id = toast(t("justSponsored"), {
        duration: 10_000,
        action: {
          label: t("sponsored"),
          onClick: () => {
            clearTimeout(secondLook);
            void sponsored();
          },
        },
      });
      clearTimeout(secondLook);
      secondLook = setTimeout(async () => {
        if (await lookForSponsorship()) toast.dismiss(id);
      }, SECOND_LOOK_MS);
    });
  }, [inFocus]);

  const minimized = !!supporter?.minimized && !supporter.banner && !supporter.supporter;
  if (!supporter?.banner && !minimized && dialog === null) return null;

  return (
    <>
      {minimized && (
        <SidebarLink
          href={SPONSORS_URL}
          label={t("sponsorUs")}
          icon={SponsorHeart}
          iconClassName="text-sponsors"
          isCollapsed={isCollapsed}
          onClick={() => {
            visitedSponsors.current = true;
          }}
        />
      )}
      {supporter?.banner && (
        <div className={cn("mb-3 space-y-3 rounded-md border p-3", isCollapsed ? "md:hidden xl:block" : "block")}>
          <div className="space-y-1">
            <h4 className="text-sm font-medium">{t("title")}</h4>
            <p className="text-xs text-muted-foreground">{t("pitch")}</p>
          </div>
          <SponsorButtons />
          <div className="flex items-center justify-between border-t pt-2">
            <QuietButton onClick={sponsored}>{t("sponsored")}</QuietButton>
            <QuietButton onClick={snooze}>
              {t("notNow")}
            </QuietButton>
          </div>
        </div>
      )}
      {supporter?.banner && (
        <TooltipProvider>
          <Tooltip delayDuration={0}>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={() => setDialog("intro")}
                aria-label={t("title")}
                className={cn(
                  "mx-auto mb-3 hidden h-12 w-12 items-center justify-center rounded-md border text-sponsors transition-colors hover:bg-accent",
                  isCollapsed && "md:flex xl:hidden",
                )}
              >
                <SponsorHeart />
              </button>
            </TooltipTrigger>
            <TooltipContent side="right">{t("title")}</TooltipContent>
          </Tooltip>
        </TooltipProvider>
      )}
      <SupporterDialog mode={dialog} onSponsored={sponsored} onClose={() => setDialog(null)} />
    </>
  );
}

function SponsorButtons() {
  const t = useTranslations("supporter");
  return (
    <div className="space-y-1.5">
      <Button size="sm" className="h-10 w-full gap-1.5 text-xs md:h-8" asChild>
        <a href={SPONSOR_TIER_URL} target="_blank" rel="noopener noreferrer">
          <SponsorHeart className="size-3.5 text-sponsors-on-primary" />
          {t("sponsorOnce")}
          <ExternalLink className="size-3" aria-hidden="true" />
        </a>
      </Button>
      <a
        href={SPONSORS_URL}
        target="_blank"
        rel="noopener noreferrer"
        className="block py-1.5 text-center text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline md:py-0.5"
      >
        {t("anyAmount")}
      </a>
    </div>
  );
}

function QuietButton({ className, ...props }: React.ComponentProps<"button">) {
  return (
    <button
      type="button"
      className={cn(
        "rounded-sm py-2 text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:py-1",
        className,
      )}
      {...props}
    />
  );
}

/**
 * The thank-you, shown once when a sponsorship is found (firstTime) and
 * again from the heart by the version.
 */
function ThanksBody({
  supporter,
  firstTime,
  onDone,
}: {
  supporter: { login: string | null; since: string };
  firstTime: boolean;
  onDone: () => void;
}) {
  const t = useTranslations("supporter");
  const tCommon = useTranslations("common");
  const since = new Date(supporter.since);
  return (
    <>
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          <SponsorHeart className="size-5 text-sponsors" />
          {t("thanksTitle")}
        </DialogTitle>
        <DialogDescription>
          {supporter.login ? t("thanksFrom", { login: supporter.login }) : t("thanksAnonymous")}
          {firstTime && ` ${t("bannerGone")}`}
        </DialogDescription>
      </DialogHeader>
      {!Number.isNaN(since.getTime()) && (
        <p className="text-sm text-muted-foreground">
          {t("since", {
            date: since.toLocaleDateString(formatLocale(), { day: "numeric", month: "long", year: "numeric" }),
          })}
        </p>
      )}
      <DialogFooter className="flex-row items-center justify-between sm:justify-between">
        <a
          href={SPONSORS_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1.5 text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
        >
          {t("yourSponsorship")}
          <ExternalLink className="size-3" aria-hidden="true" />
        </a>
        <Button onClick={onDone}>{tCommon("done")}</Button>
      </DialogFooter>
    </>
  );
}

/** The pitch (from the collapsed sidebar) and the check on GitHub. */
function SupporterDialog({
  mode,
  onSponsored,
  onClose,
}: {
  mode: "intro" | "check" | null;
  onSponsored: () => void;
  onClose: () => void;
}) {
  const t = useTranslations("supporter");
  const [checking, setChecking] = useState(false);
  const [outcome, setOutcome] = useState<CheckResult | null>(null);
  const [login, setLogin] = useState("");
  // The username the last check was for, so "Check again" repeats it.
  const [checked, setChecked] = useState<string | undefined>();

  const check = async (other?: string) => {
    setChecked(other);
    setChecking(true);
    const result = (await post<CheckResult>({ action: "check", login: other })) ?? { result: "error" };
    setChecking(false);
    setOutcome(result);
    if (result.result === "found" && state) {
      setState({ ...state, banner: false, supporter: { login: result.login, since: new Date().toISOString() } });
    }
  };

  useEffect(() => {
    if (mode === "check") {
      setOutcome(null);
      void check();
    }
  }, [mode]);

  const close = () => {
    setOutcome(null);
    setLogin("");
    setChecked(undefined);
    onClose();
  };

  return (
    <Dialog open={mode !== null} onOpenChange={(open) => !open && close()}>
      <DialogContent className="sm:max-w-sm">
        {mode === "intro" ? (
          <>
            <DialogHeader>
              <DialogTitle>{t("title")}</DialogTitle>
              <DialogDescription>{t("pitch")}</DialogDescription>
            </DialogHeader>
            <SponsorButtons />
            <DialogFooter className="flex-row justify-between sm:justify-between">
              <QuietButton onClick={onSponsored}>{t("sponsored")}</QuietButton>
              <QuietButton
                onClick={() => {
                  void snooze();
                  close();
                }}
              >
                {t("notNow")}
              </QuietButton>
            </DialogFooter>
          </>
        ) : outcome?.result === "found" ? (
          <ThanksBody supporter={{ login: outcome.login, since: new Date().toISOString() }} firstTime onDone={close} />
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>{t("checkTitle")}</DialogTitle>
              <DialogDescription>{t("checkDescription")}</DialogDescription>
            </DialogHeader>

            <div aria-live="polite" className="text-sm">
              {checking && (
                <p className="flex items-center gap-2 text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  {t("checking")}
                </p>
              )}
              {!checking && (outcome?.result === "error" || outcome?.result === "skipped") && (
                <p className="text-muted-foreground">{t("unreachable")}</p>
              )}
              {!checking && outcome?.result === "not-found" && (
                <form
                  className="space-y-3"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (login.trim()) void check(login.trim().replace(/^@/, ""));
                  }}
                >
                  <p className="text-muted-foreground">
                    {outcome.login ? t("notFoundFor", { login: outcome.login }) : t("notFound")}{" "}
                    {checked ? t("otherAccountPublicOnly") : t("newSponsorshipHint")}
                  </p>
                  <div className="space-y-1.5">
                    <Label htmlFor="supporter-login">{t("username")}</Label>
                    <div className="flex gap-2">
                      <Input
                        id="supporter-login"
                        value={login}
                        onChange={(event) => setLogin(event.target.value)}
                        placeholder="octocat"
                        autoComplete="off"
                        spellCheck={false}
                      />
                      <Button type="submit" variant="outline" disabled={!login.trim()}>
                        {t("check")}
                      </Button>
                    </div>
                  </div>
                </form>
              )}
            </div>

            <DialogFooter className="flex-row justify-end gap-2">
              {!checking && outcome && (
                <Button variant="outline" onClick={() => void check(checked)}>
                  {outcome.result === "not-found" ? t("checkAgain") : t("tryAgain")}
                </Button>
              )}
              {!checking && outcome?.result === "not-found" ? (
                <Button
                  variant="ghost"
                  onClick={() => {
                    // Private sponsorships of another account cannot be found.
                    void hideForGood();
                    close();
                    toast.success(t("bannerGone"));
                  }}
                >
                  {t("hideAnyway")}
                </Button>
              ) : (
                <Button
                  variant="ghost"
                  onClick={() => {
                    void snooze();
                    close();
                  }}
                >
                  {t("notNow")}
                </Button>
              )}
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

/**
 * The heart by the version for a supporter. It opens the thank-you, which
 * also opens by itself once when the quiet check found a sponsorship.
 */
export function SupporterMark() {
  const t = useTranslations("supporter");
  const supporter = useSupporter();
  const [open, setOpen] = useState(false);
  const [firstTime, setFirstTime] = useState(false);

  useEffect(() => {
    if (supporter?.welcome && state) {
      setState({ ...state, welcome: false });
      setFirstTime(true);
      setOpen(true);
    }
  }, [supporter?.welcome]);

  if (!supporter?.supporter) return null;
  return (
    <>
      <TooltipProvider>
        <Tooltip delayDuration={0}>
          <TooltipTrigger asChild>
            <button
              type="button"
              onClick={() => {
                setFirstTime(false);
                setOpen(true);
              }}
              aria-label={t("markLabel")}
              className="inline-flex items-center rounded-sm text-sponsors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <SponsorHeart className="size-3" />
            </button>
          </TooltipTrigger>
          <TooltipContent>{t("markLabel")}</TooltipContent>
        </Tooltip>
      </TooltipProvider>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-sm">
          <ThanksBody supporter={supporter.supporter} firstTime={firstTime} onDone={() => setOpen(false)} />
        </DialogContent>
      </Dialog>
    </>
  );
}
