import { useEffect, useState, useSyncExternalStore } from "react";
import { ExternalLink, Heart, Loader2 } from "lucide-react";
import { toast } from "sonner";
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
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";

/** The $25 one-time tier on GitHub Sponsors. */
export const SPONSOR_TIER_URL = "https://github.com/sponsors/arunavo4/sponsorships?tier_id=691941";
/** Every tier, for any other amount. */
export const SPONSORS_URL = "https://github.com/sponsors/arunavo4";

export interface SupporterState {
  /** Whether this account should see the banner now. */
  banner: boolean;
  /** Set once the account is a supporter; login is null when it said so with no token to check. */
  supporter: { login: string | null; since: string } | null;
  /** Whether a GitHub token is saved to check with. */
  canCheck: boolean;
}

type CheckResult =
  | { result: "found"; login: string }
  | { result: "not-found"; login: string | null }
  | { result: "error" };

// One copy of the state for the banner and the supporter mark by the version.
let state: SupporterState | null = null;
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();
const setState = (next: SupporterState | null) => {
  state = next;
  listeners.forEach((listener) => listener());
};

function load() {
  loading ??= fetch(withBase("/api/supporter"))
    .then((response) => (response.ok ? response.json() : null))
    .then((data: SupporterState | null) => setState(data))
    .catch(() => {});
  return loading;
}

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
  if (state) setState({ ...state, banner: false });
  await post({ action: "snooze" });
}

/**
 * Asks for a sponsorship, above the help card in the sidebar. Nothing in the
 * app depends on it: "Not now" hides it for 15 days, and a sponsorship found
 * on GitHub hides it for good, per account.
 */
export function SupporterBanner({ isCollapsed }: { isCollapsed: boolean }) {
  const supporter = useSupporter();
  const [dialog, setDialog] = useState<"intro" | "check" | null>(null);

  if (!supporter?.banner && dialog === null) return null;

  const sponsored = async () => {
    if (!supporter?.canCheck) {
      // Nothing to check with: take their word for it.
      if (state) setState({ ...state, banner: false });
      setDialog(null);
      await post({ action: "hide" });
      toast.success("Reminder hidden. No GitHub token is saved, so the sponsorship was not checked.");
      return;
    }
    setDialog("check");
  };

  return (
    <>
      {supporter?.banner && (
        <div className={cn("mb-3 space-y-3 rounded-md border p-3", isCollapsed ? "md:hidden xl:block" : "block")}>
          <div className="space-y-1">
            <h4 className="text-sm font-medium">Support Gitea Mirror</h4>
            <p className="text-xs text-muted-foreground">Help fund its upkeep. Every feature stays free.</p>
          </div>
          <SponsorButtons />
          <div className="flex items-center justify-between border-t pt-2">
            <QuietButton onClick={sponsored}>I've sponsored</QuietButton>
            <QuietButton onClick={snooze} title="Hide for 15 days">
              Not now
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
                aria-label="Support Gitea Mirror"
                className={cn(
                  "mx-auto mb-3 hidden h-12 w-12 items-center justify-center rounded-md border text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground",
                  isCollapsed && "md:flex xl:hidden",
                )}
              >
                <Heart className="h-4 w-4" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="right">Support Gitea Mirror</TooltipContent>
          </Tooltip>
        </TooltipProvider>
      )}
      <SupporterDialog
        mode={dialog}
        onSponsored={sponsored}
        onClose={() => setDialog(null)}
      />
    </>
  );
}

function SponsorButtons() {
  return (
    <div className="space-y-1.5">
      <Button variant="outline" size="sm" className="h-10 w-full gap-1.5 text-xs md:h-8" asChild>
        <a href={SPONSOR_TIER_URL} target="_blank" rel="noopener noreferrer">
          Sponsor $25 once
          <ExternalLink className="size-3" aria-hidden="true" />
        </a>
      </Button>
      <a
        href={SPONSORS_URL}
        target="_blank"
        rel="noopener noreferrer"
        className="block py-1.5 text-center text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline md:py-0.5"
      >
        or any amount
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
              <DialogTitle>Support Gitea Mirror</DialogTitle>
              <DialogDescription>Help fund its upkeep. Every feature stays free.</DialogDescription>
            </DialogHeader>
            <SponsorButtons />
            <DialogFooter className="flex-row justify-between sm:justify-between">
              <QuietButton onClick={onSponsored}>I've sponsored</QuietButton>
              <QuietButton
                onClick={() => {
                  void snooze();
                  close();
                }}
                title="Hide for 15 days"
              >
                Not now
              </QuietButton>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>
                {outcome?.result === "found" ? "Thanks for supporting Gitea Mirror" : "Check your sponsorship"}
              </DialogTitle>
              <DialogDescription>
                {outcome?.result === "found"
                  ? `Found a sponsorship from @${outcome.login}. The reminder is gone for your account.`
                  : "Gitea Mirror asks GitHub with the token you saved."}
              </DialogDescription>
            </DialogHeader>

            <div aria-live="polite" className="text-sm">
              {checking && (
                <p className="flex items-center gap-2 text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  Checking GitHub…
                </p>
              )}
              {!checking && outcome?.result === "error" && (
                <p className="text-muted-foreground">GitHub could not be reached. Try again in a moment.</p>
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
                    {outcome.login ? `No sponsorship found for @${outcome.login}.` : "No sponsorship found."}{" "}
                    {checked
                      ? "For another account, only public sponsorships show up."
                      : "A new sponsorship can take a minute to show up. Sponsored from another account? Enter its GitHub username."}
                  </p>
                  <div className="space-y-1.5">
                    <Label htmlFor="supporter-login">GitHub username</Label>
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
                        Check
                      </Button>
                    </div>
                  </div>
                </form>
              )}
            </div>

            <DialogFooter className="flex-row justify-end gap-2">
              {outcome?.result === "found" ? (
                <Button onClick={close}>Done</Button>
              ) : (
                <>
                  {!checking && (outcome?.result === "error" || outcome?.result === "not-found") && (
                    <Button variant="outline" onClick={() => void check(checked)}>
                      {outcome.result === "error" ? "Try again" : "Check again"}
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    onClick={() => {
                      void snooze();
                      close();
                    }}
                  >
                    Not now
                  </Button>
                </>
              )}
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** A small heart by the version once a sponsorship was found. */
export function SupporterMark() {
  const supporter = useSupporter();
  if (!supporter?.supporter) return null;
  return (
    <TooltipProvider>
      <Tooltip delayDuration={0}>
        <TooltipTrigger asChild>
          <span
            tabIndex={0}
            role="img"
            aria-label="Project supporter. Thank you!"
            className="inline-flex items-center rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Heart className="size-3" aria-hidden="true" />
          </span>
        </TooltipTrigger>
        <TooltipContent>Project supporter. Thank you!</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
