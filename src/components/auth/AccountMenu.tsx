import { useEffect, useState } from "react";
import { useTranslations } from "use-intl";
import { toast } from "sonner";
import { KeyRound, LogOut, Mail, ScrollText, ShieldCheck } from "lucide-react";
import { useAuth } from "@/hooks/useAuth";
import { authClient } from "@/lib/auth-client";
import { withBase } from "@/lib/base-path";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ChangePasswordDialog } from "./ChangePasswordDialog";
import { ChangeEmailDialog } from "./ChangeEmailDialog";
import { TwoFactorDialog } from "./TwoFactorDialog";
import { Switch } from "@/components/ui/switch";
import { openWhatsNew } from "@/components/layout/WhatsNewDialog";
import { useMenuFocusReturn } from "@/components/layout/header-controls";

export function AccountMenu() {
  const t = useTranslations("account");
  const { user, logout, refreshUser } = useAuth();
  const focusReturn = useMenuFocusReturn();
  const [hasPassword, setHasPassword] = useState<boolean | null>(null);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [emailOpen, setEmailOpen] = useState(false);
  const [twoFactorOpen, setTwoFactorOpen] = useState(false);

  useEffect(() => {
    if (!user) {
      setHasPassword(null);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const accounts = await authClient.listAccounts();
        if (cancelled) return;
        const list = Array.isArray(accounts) ? accounts : accounts?.data;
        setHasPassword(
          Array.isArray(list) && list.some((a) => a.providerId === "credential")
        );
      } catch {
        // Fail open: if we can't check, show the option rather than locking the
        // user out of changing their password.
        if (!cancelled) setHasPassword(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [user?.id]);

  if (!user) {
    return (
      <Button variant="outline" size="sm" asChild>
        <a href={withBase("/login")}>{t("login")}</a>
      </Button>
    );
  }

  const handleLogout = async () => {
    toast.success(t("loggedOut"));
    await new Promise((resolve) => setTimeout(resolve, 500));
    logout();
  };

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="outline"
            size="lg"
            className="relative h-10 w-10 rounded-full p-0"
            {...focusReturn.trigger}
          >
            <Avatar className="h-full w-full">
              <AvatarImage src={user.image || ""} alt={user.name || user.email} />
              <AvatarFallback>
                {(user.name || user.email || "U").charAt(0).toUpperCase()}
              </AvatarFallback>
            </Avatar>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-60" {...focusReturn.content}>
          <DropdownMenuLabel className="font-normal">
            <div className="flex flex-col gap-0.5">
              {user.name && (
                <span className="text-sm font-medium leading-none">
                  {user.name}
                </span>
              )}
              <span className="text-xs leading-none text-muted-foreground truncate">
                {user.email}
              </span>
            </div>
          </DropdownMenuLabel>
          <DropdownMenuSeparator />
          {hasPassword && (
            <DropdownMenuItem
              onSelect={() => setPasswordOpen(true)}
              className="cursor-pointer"
            >
              <KeyRound className="h-4 w-4 mr-2" />
              {t("changePassword")}
            </DropdownMenuItem>
          )}
          {/* 2FA only guards the password login, so it needs a password (#552).
              Off, the item offers the setup (a QR code each time); on, it
              shows a switch, and flipping it asks for the password to turn
              2FA off. The switch only shows the state; the item opens the
              dialog. */}
          {hasPassword && (
            <DropdownMenuItem
              onSelect={() => setTwoFactorOpen(true)}
              className="cursor-pointer"
              aria-label={user.twoFactorEnabled ? t("twoFactorOnAria") : t("twoFactorOffAria")}
            >
              <ShieldCheck className="h-4 w-4 mr-2" />
              {t("twoFactor")}
              {user.twoFactorEnabled ? (
                <Switch
                  checked
                  tabIndex={-1}
                  aria-hidden="true"
                  className="ml-auto pointer-events-none"
                />
              ) : (
                <span className="ml-auto rounded-md border px-1.5 py-0.5 text-xs font-medium leading-none">{t("twoFactorSetUp")}</span>
              )}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem
            onSelect={() => setEmailOpen(true)}
            className="cursor-pointer"
          >
            <Mail className="h-4 w-4 mr-2" />
            {t("changeEmail")}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={openWhatsNew} className="cursor-pointer">
            <ScrollText className="h-4 w-4 mr-2" />
            {t("whatsNew")}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={handleLogout} className="cursor-pointer">
            <LogOut className="h-4 w-4 mr-2" />
            {t("logout")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      {hasPassword && (
        <ChangePasswordDialog
          open={passwordOpen}
          onOpenChange={setPasswordOpen}
        />
      )}
      {hasPassword && (
        <TwoFactorDialog
          open={twoFactorOpen}
          onOpenChange={setTwoFactorOpen}
          enabled={user.twoFactorEnabled === true}
          onChanged={refreshUser}
        />
      )}
      <ChangeEmailDialog
        open={emailOpen}
        onOpenChange={setEmailOpen}
        currentEmail={user.email}
        onUpdated={refreshUser}
      />
    </>
  );
}
