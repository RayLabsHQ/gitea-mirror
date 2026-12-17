import { Fragment, useCallback, useEffect, useState } from "react";
import { ExternalLink } from "lucide-react";
import { useTranslations } from "use-intl";
import { withBase } from "@/lib/base-path";
import type { Inline, Release, WhatsNew } from "@/lib/release-notes";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

const OPEN_EVENT = "gitea-mirror:whats-new";
const RELEASES_URL = "https://github.com/RayLabsHQ/gitea-mirror/releases";

/** Opens the What's new dialog with the latest releases (account menu, sidebar version). */
export function openWhatsNew() {
  window.dispatchEvent(new Event(OPEN_EVENT));
}

async function request(method: "GET" | "POST"): Promise<WhatsNew | null> {
  const response = await fetch(withBase("/api/whats-new"), {
    method,
    headers: { "Content-Type": "application/json" },
    ...(method === "POST" ? { body: "{}" } : {}),
  });
  if (!response.ok) return null;
  return method === "GET" ? ((await response.json()) as WhatsNew) : null;
}

/**
 * Shows the release notes of an update once per account, the first time it
 * opens the app on the new version, and the latest releases on request.
 */
export function WhatsNewDialog() {
  const t = useTranslations("whatsNew");
  const tCommon = useTranslations("common");
  const [data, setData] = useState<WhatsNew | null>(null);
  const [mode, setMode] = useState<"unseen" | "recent" | null>(null);

  useEffect(() => {
    let cancelled = false;
    request("GET")
      .then((result) => {
        if (cancelled || !result) return;
        setData(result);
        if (result.unseen.length > 0) setMode("unseen");
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const open = async () => {
      if (!data) {
        const result = await request("GET").catch(() => null);
        if (result) setData(result);
      }
      setMode((current) => current ?? "recent");
    };
    window.addEventListener(OPEN_EVENT, open);
    return () => window.removeEventListener(OPEN_EVENT, open);
  }, [data]);

  const close = useCallback(() => {
    if (mode === "unseen") {
      setData((current) => (current ? { ...current, unseen: [] } : current));
      request("POST").catch(() => {});
    }
    setMode(null);
  }, [mode]);

  const releases = mode === "unseen" ? data?.unseen ?? [] : data?.recent ?? [];
  const version = data?.version;

  return (
    <Dialog open={mode !== null} onOpenChange={(open) => !open && close()}>
      <DialogContent className="gap-0 p-0 sm:max-w-2xl">
        <DialogHeader className="px-6 pt-6 pb-4">
          <DialogTitle>{t("title")}</DialogTitle>
          <DialogDescription>
            {mode === "unseen"
              ? t("updatedTo", { version: version ?? "" })
              : version
                ? t("latestWithVersion", { version })
                : t("latest")}
          </DialogDescription>
        </DialogHeader>

        <div className="max-h-[min(65vh,40rem)] divide-y overflow-y-auto border-y">
          {releases.length === 0 ? (
            <p className="px-6 py-8 text-sm text-muted-foreground">
              {t("noNotes")}
            </p>
          ) : (
            releases.map((release) => <ReleaseNotes key={release.version} release={release} />)
          )}
        </div>

        <DialogFooter className="flex-row items-center justify-between gap-3 px-6 py-4 sm:justify-between">
          <a
            href={RELEASES_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          >
            {t("allReleases")}
          </a>
          <Button onClick={close}>{tCommon("done")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ReleaseNotes({ release }: { release: Release }) {
  const t = useTranslations("whatsNew");
  return (
    <section className="space-y-4 px-6 py-5">
      <div className="flex items-baseline justify-between gap-4">
        <h3 className="text-base font-semibold tabular-nums">v{release.version}</h3>
        <a
          href={release.url}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
        >
          {t("onGitHub")}
          <ExternalLink className="h-3 w-3" aria-hidden="true" />
        </a>
      </div>
      {release.sections.map((section) => (
        <div key={section.title} className="space-y-2">
          <h4 className="text-sm font-medium">{section.title}</h4>
          <ul className="list-disc space-y-2 pl-5 text-sm leading-relaxed text-muted-foreground marker:text-muted-foreground/60">
            {section.items.map((item, index) => (
              <li key={index}>
                <InlineText nodes={item} />
              </li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}

function InlineText({ nodes }: { nodes: Inline[] }) {
  return (
    <>
      {nodes.map((node, index) => {
        switch (node.type) {
          case "text":
            return <Fragment key={index}>{node.text}</Fragment>;
          case "strong":
            return (
              <strong key={index} className="font-medium text-foreground">
                <InlineText nodes={node.children} />
              </strong>
            );
          case "code":
            return (
              <code key={index} className="rounded bg-muted px-1 py-0.5 font-mono text-[0.85em] text-foreground">
                {node.text}
              </code>
            );
          case "link":
            return (
              <a
                key={index}
                href={node.href}
                target="_blank"
                rel="noopener noreferrer"
                className="text-foreground underline decoration-muted-foreground/40 underline-offset-2 hover:decoration-foreground"
              >
                <InlineText nodes={node.children} />
              </a>
            );
        }
      })}
    </>
  );
}
