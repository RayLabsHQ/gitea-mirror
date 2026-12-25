import { useState, useEffect, createContext, useContext } from "react";
import { useTranslations } from "use-intl";
import { Header } from "./Header";
import { Sidebar } from "./Sidebar";
import { Dashboard } from "@/components/dashboard/Dashboard";
import Repository from "../repositories/Repository";
import Providers from "./Providers";
import { ConfigTabs } from "../config/ConfigTabs";
import { ActivityLog } from "../activity/ActivityLog";
import { Organization } from "../organizations/Organization";
import { Storage } from "../storage/Storage";
import { Toaster } from "@/components/ui/sonner";
import { WhatsNewDialog } from "./WhatsNewDialog";
import { useAuth } from "@/hooks/useAuth";
import { useConfigStatus } from "@/hooks/useConfigStatus";
import { stripBasePath, withBase } from "@/lib/base-path";
import { cn } from "@/lib/utils";
import { I18nProvider } from "@/i18n/I18nProvider";
import type { Locale } from "@/i18n/config";
import type { Messages } from "@/i18n/messages";
import type { LogLevelStatus } from "@/lib/log-level";

// Navigation context to signal when navigation happens. It also carries the
// section the pages scroll in, for lists virtualized against the page scroll.
const NavigationContext = createContext<{ navigationKey: number; pageScrollElement: HTMLElement | null }>({
  navigationKey: 0,
  pageScrollElement: null,
});

export const useNavigation = () => useContext(NavigationContext);

interface AppProps {
  page:
    | "dashboard"
    | "repositories"
    | "organizations"
    | "storage"
    | "configuration"
    | "activity-log";
  locale: Locale;
  messages: Messages;
  /** What the server log is written at, for the instance owner. */
  logLevel: LogLevelStatus | null;
  "client:load"?: boolean;
  "client:idle"?: boolean;
  "client:visible"?: boolean;
  "client:media"?: string;
  "client:only"?: boolean | string;
}

export default function App({ page, locale, messages, logLevel }: AppProps) {
  return (
    <I18nProvider locale={locale} messages={messages}>
      <Providers>
        <AppWithProviders page={page} logLevel={logLevel} />
      </Providers>
    </I18nProvider>
  );
}

function AppWithProviders({ page: initialPage, logLevel }: Pick<AppProps, "page" | "logLevel">) {
  const t = useTranslations("common");
  const tTitle = useTranslations("titles");
  const { user, isLoading: authLoading } = useAuth();
  const { isLoading: configLoading } = useConfigStatus();
  const [currentPage, setCurrentPage] = useState<AppProps['page']>(initialPage);
  const [navigationKey, setNavigationKey] = useState(0);
  const [pageScrollElement, setPageScrollElement] = useState<HTMLElement | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    // Check if we're on medium screens (768px - 1280px)
    if (typeof window !== 'undefined') {
      return window.innerWidth >= 768 && window.innerWidth < 1280;
    }
    return false;
  });

  // Handle navigation from sidebar
  const handleNavigation = (pageName: string) => {
    setCurrentPage(pageName as AppProps['page']);
    // Increment navigation key to force components to refresh their loading state
    setNavigationKey(prev => prev + 1);
  };

  // Handle browser back/forward navigation
  useEffect(() => {
    const handlePopState = () => {
      const path = stripBasePath(window.location.pathname);
      const pageMap: Record<string, AppProps['page']> = {
        '/': 'dashboard',
        '/repositories': 'repositories',
        '/organizations': 'organizations',
        '/storage': 'storage',
        '/config': 'configuration',
        '/activity': 'activity-log'
      };

      const pageName = pageMap[path] || 'dashboard';
      setCurrentPage(pageName);
      // Also increment navigation key for browser navigation to trigger loading states
      setNavigationKey(prev => prev + 1);
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  // The server sets the title of the page it renders; the ones opened from
  // there set their own (#861).
  useEffect(() => {
    document.title = tTitle(currentPage === "activity-log" ? "activity" : currentPage);
  }, [currentPage, tTitle]);

  // Handle window resize to auto-collapse sidebar on medium screens
  useEffect(() => {
    const handleResize = () => {
      const width = window.innerWidth;
      // Auto-collapse on medium screens (768px - 1280px)
      if (width >= 768 && width < 1280) {
        setSidebarCollapsed(true);
      } else if (width >= 1280) {
        // Expand on large screens
        setSidebarCollapsed(false);
      }
    };

    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  // Show loading state only during initial auth/config loading
  const isInitialLoading = authLoading || (configLoading && !user);

  if (isInitialLoading) {
    return (
      <main className="flex min-h-screen flex-col items-center justify-center">
        <div className="flex flex-col items-center gap-4">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
          <p className="text-sm text-muted-foreground">{t("loading")}</p>
        </div>
      </main>
    );
  }

  // Redirect to login if not authenticated
  if (!authLoading && !user) {
    // Use window.location for client-side redirect
    if (typeof window !== 'undefined') {
      window.location.href = withBase('/login');
    }
    return null;
  }

  return (
    <NavigationContext.Provider value={{ navigationKey, pageScrollElement }}>
      <main className="flex h-dvh flex-col overflow-hidden">
        <Header 
          currentPage={currentPage} 
          onNavigate={handleNavigation} 
          onMenuClick={() => setSidebarOpen(!sidebarOpen)}
          onToggleCollapse={() => setSidebarCollapsed(!sidebarCollapsed)}
          isSidebarCollapsed={sidebarCollapsed}
          isSidebarOpen={sidebarOpen}
          logLevel={logLevel}
        />
        <div className="flex flex-1 min-h-0 relative">
          <Sidebar 
            onNavigate={handleNavigation} 
            isOpen={sidebarOpen}
            isCollapsed={sidebarCollapsed}
            onClose={() => setSidebarOpen(false)}
          />
          {/* The section scrolls at full width, so the scrollbar stays at the
              window's edge; the page inside stops growing on wide screens and
              sits in the middle of the space next to the sidebar. */}
          <section ref={setPageScrollElement} className="flex-1 min-h-0 p-4 sm:p-6 overflow-y-auto">
            <div
              className={cn(
                "mx-auto w-full",
                // Settings rows read best narrower; tables get more room.
                currentPage === "configuration" ? "max-w-7xl" : "max-w-[100rem]",
                // These size their tables to the window.
                (currentPage === "repositories" || currentPage === "activity-log") && "h-full",
                currentPage === "storage" && "lg:h-full"
              )}
            >
              {currentPage === "dashboard" && <Dashboard />}
              {currentPage === "repositories" && <Repository />}
              {currentPage === "organizations" && <Organization />}
              {currentPage === "storage" && <Storage />}
              {currentPage === "configuration" && <ConfigTabs />}
              {currentPage === "activity-log" && <ActivityLog />}
            </div>
          </section>
        </div>
        <Toaster position="top-center" />
        <WhatsNewDialog />
      </main>
    </NavigationContext.Provider>
  );
}
