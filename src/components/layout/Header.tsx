import { useTranslations } from "use-intl";
import { useAuth } from "@/hooks/useAuth";
import { Button } from "@/components/ui/button";

import { TimeFormatToggle } from "@/components/layout/TimeFormatToggle";
import { LanguageMenu } from "@/i18n/LanguageMenu";
import { LogLevelMenu } from "@/components/layout/LogLevelMenu";
import { headerControl } from "@/components/layout/header-controls";
import { Skeleton } from "@/components/ui/skeleton";
import { useLiveRefresh } from "@/hooks/useLiveRefresh";
import { useConfigStatus } from "@/hooks/useConfigStatus";
import { PanelRightOpen, PanelRightClose } from "lucide-react";
import { AccountMenu } from "@/components/auth/AccountMenu";
import { withBase } from "@/lib/base-path";

interface HeaderProps {
  currentPage?: "dashboard" | "repositories" | "organizations" | "storage" | "configuration" | "activity-log";
  onNavigate?: (page: string) => void;
  onMenuClick: () => void;
  onToggleCollapse?: () => void;
  isSidebarCollapsed?: boolean;
  isSidebarOpen?: boolean;
}

export function Header({ currentPage, onNavigate, onMenuClick, onToggleCollapse, isSidebarCollapsed, isSidebarOpen }: HeaderProps) {
  const t = useTranslations("header");
  const tNav = useTranslations("nav");
  const { isLoading } = useAuth();
  const { isLiveEnabled, toggleLive } = useLiveRefresh();
  const { isFullyConfigured, isLoading: configLoading } = useConfigStatus();

  // Show Live button on all pages except configuration
  const showLiveButton = currentPage && currentPage !== "configuration";

  // Determine button state and tooltip
  const isLiveActive = isLiveEnabled && isFullyConfigured;
  const getTooltip = () => {
    if (configLoading) {
      return t("liveLoading");
    }
    if (!isFullyConfigured) {
      return isLiveEnabled ? t("liveNeedsConfigOn") : t("liveNeedsConfigOff");
    }
    return isLiveEnabled ? t("liveDisable") : t("liveEnable");
  };

  // Auth buttons skeleton loader
  function AuthButtonsSkeleton() {
    return (
      <>
        <Skeleton className="h-10 w-10 rounded-full" /> {/* Avatar placeholder */}
        <Skeleton className="h-10 w-24" /> {/* Button placeholder */}
      </>
    );
  }

  return (
    <header className="border-b bg-background">
      <div className="flex h-[4.5rem] items-center justify-between px-4 sm:px-6">
        <div className="flex items-center lg:gap-12 md:gap-6 gap-4">
          {/* Sidebar Toggle - Mobile uses slide-in, Medium uses collapse */}
          <Button
            variant="outline"
            size="icon"
            className="md:hidden h-10 w-10"
            onClick={onMenuClick}
          >
            {isSidebarOpen ? (
              <PanelRightOpen className="h-5 w-5" />
            ) : (
              <PanelRightClose className="h-5 w-5" />
            )}
            <span className="sr-only">{tNav("toggleMenu")}</span>
          </Button>
          
          {/* Sidebar Collapse Toggle - Only on medium screens (768px - 1280px) */}
          <Button
            variant="ghost"
            size="icon"
            className="hidden md:flex xl:hidden h-10 w-10"
            onClick={onToggleCollapse}
            title={isSidebarCollapsed ? tNav("expandSidebar") : tNav("collapseSidebar")}
          >
            {isSidebarCollapsed ? (
              <PanelRightClose className="h-5 w-5" />
            ) : (
              <PanelRightOpen className="h-5 w-5" />
            )}
            <span className="sr-only">{tNav("toggleSidebar")}</span>
          </Button>
          
          <button
            onClick={() => {
              if (currentPage !== 'dashboard') {
                window.history.pushState({}, '', withBase('/'));
                onNavigate?.('dashboard');
              }
            }}
            className="flex items-center gap-2 py-1 hover:opacity-80 transition-opacity"
          >
            <img
              src={withBase('/logo.png')}
              alt={tNav("logoAlt")}
              className="h-5 w-6"
            />
            <span className="text-xl font-bold hidden sm:inline">Gitea Mirror</span>
          </button>
        </div>

        <div className="flex items-center gap-3">
          <div className="flex items-center gap-0.5 rounded-lg bg-muted p-1">
          {showLiveButton && (
            <Button
              variant="ghost"
              className={headerControl}
              onClick={toggleLive}
              title={getTooltip()}
            >
              <div className={`size-3 rounded-full ${
                configLoading
                  ? 'bg-yellow-400 animate-pulse'
                  : isLiveActive
                    ? 'bg-emerald-400 animate-pulse'
                    : isLiveEnabled
                      ? 'bg-orange-400'
                      : 'bg-gray-500'
              }`} />
              <span className="text-[13px] font-medium hidden sm:inline">{t("live")}</span>
            </Button>
          )}

          {/* Live refreshes nothing on the Configuration page, so the server
              log's level takes its place there (#717). */}
          {currentPage === "configuration" && <LogLevelMenu />}

          <TimeFormatToggle />

          <LanguageMenu />
          </div>

          {isLoading ? <AuthButtonsSkeleton /> : <AccountMenu />}
        </div>
      </div>
    </header>
  );
}
