import { useEffect, useState } from "react";
import { useTranslations } from "use-intl";
import { healthApi } from "@/lib/api";
import { openWhatsNew } from "./WhatsNewDialog";
import { SupporterMark } from "./SupporterBanner";

export function VersionInfo() {
  const t = useTranslations("version");
  const [versionInfo, setVersionInfo] = useState<{
    current: string;
    latest: string;
    updateAvailable: boolean;
  }>({
    current: "loading...",
    latest: "",
    updateAvailable: false
  });

  useEffect(() => {
    const fetchVersion = async () => {
      try {
        const healthData = await healthApi.check();
        setVersionInfo({
          current: healthData.version || "unknown",
          latest: healthData.latestVersion || "unknown",
          updateAvailable: healthData.updateAvailable || false
        });
      } catch (error) {
        console.error("Failed to fetch version:", error);
        setVersionInfo({
          current: "unknown",
          latest: "",
          updateAvailable: false
        });
      }
    };

    fetchVersion();
  }, []);

  return (
    <div className="text-xs text-muted-foreground text-center pt-2 pb-3 border-t border-border mt-2">
      {versionInfo.updateAvailable ? (
        <div className="flex flex-col items-center gap-1">
          <CurrentVersion version={versionInfo.current} />
          <span className="text-primary">{t("available", { version: versionInfo.latest })}</span>
        </div>
      ) : (
        <CurrentVersion version={versionInfo.current} />
      )}
    </div>
  );
}

/** The running version, which opens What's new, and the supporter mark. */
function CurrentVersion({ version }: { version: string }) {
  const t = useTranslations("version");
  return (
    <span className="inline-flex items-center gap-1.5">
      <button
        type="button"
        onClick={openWhatsNew}
        title={t("whatsNew")}
        className="rounded-sm underline-offset-4 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        v{version}
      </button>
      <SupporterMark />
    </span>
  );
}
