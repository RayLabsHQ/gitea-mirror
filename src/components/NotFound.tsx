import { useTranslations } from "use-intl";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Home, ArrowLeft, GitBranch, BookOpen, Settings, FileQuestion } from "lucide-react";
import { withBase } from "@/lib/base-path";
import { I18nProvider } from "@/i18n/I18nProvider";
import type { Locale } from "@/i18n/config";
import type { Messages } from "@/i18n/messages";

export function NotFound({ locale, messages }: { locale: Locale; messages: Messages }) {
  return (
    <I18nProvider locale={locale} messages={messages}>
      <NotFoundCard />
    </I18nProvider>
  );
}

function NotFoundCard() {
  const t = useTranslations("notFound");
  return (
    <div className="h-dvh bg-muted/30 flex items-center justify-center p-4">
      <Card className="w-full max-w-md">
        <CardHeader className="text-center pb-4">
          <div className="mx-auto mb-4 h-16 w-16 rounded-full bg-muted flex items-center justify-center">
            <FileQuestion className="h-8 w-8 text-muted-foreground" />
          </div>
          <h1 className="text-3xl font-bold">404</h1>
          <h2 className="text-xl font-semibold mt-2">{t("title")}</h2>
          <p className="text-muted-foreground mt-2">
            {t("description")}
          </p>
        </CardHeader>
        
        <CardContent className="space-y-6">
          {/* Action Buttons */}
          <div className="flex flex-col gap-3">
            <Button asChild className="w-full">
              <a href={withBase("/")}>
                <Home className="me-2 h-4 w-4" />
                {t("goToDashboard")}
              </a>
            </Button>
            <Button variant="outline" className="w-full" onClick={() => window.history.back()}>
              <ArrowLeft className="rtl:rotate-180 me-2 h-4 w-4" />
              {t("goBack")}
            </Button>
          </div>

          {/* Divider */}
          <div className="relative">
            <div className="absolute inset-0 flex items-center">
              <span className="w-full border-t" />
            </div>
            <div className="relative flex justify-center text-xs uppercase">
              <span className="bg-card px-2 text-muted-foreground">{t("orVisit")}</span>
            </div>
          </div>

          {/* Quick Links */}
          <div className="grid grid-cols-3 gap-3">
            <a 
              href={withBase("/repositories")} 
              className="flex flex-col items-center gap-2 p-3 rounded-md hover:bg-muted transition-colors"
            >
              <GitBranch className="h-5 w-5 text-muted-foreground" />
              <span className="text-xs">{t("repositories")}</span>
            </a>
            <a 
              href={withBase("/config")} 
              className="flex flex-col items-center gap-2 p-3 rounded-md hover:bg-muted transition-colors"
            >
              <Settings className="h-5 w-5 text-muted-foreground" />
              <span className="text-xs">{t("config")}</span>
            </a>
            <a 
              href="https://gitea-mirror.raylabs.io/docs/" 
              className="flex flex-col items-center gap-2 p-3 rounded-md hover:bg-muted transition-colors"
            >
              <BookOpen className="h-5 w-5 text-muted-foreground" />
              <span className="text-xs">{t("docs")}</span>
            </a>
          </div>

          {/* Error Code */}
          <div className="text-center pt-2">
            <p className="text-xs text-muted-foreground">
              {t("errorCode")} <code className="font-mono">404_NOT_FOUND</code>
            </p>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
