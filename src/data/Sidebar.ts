import {
  LayoutDashboard,
  GitFork,
  Settings,
  Activity,
  Building2,
  HardDrive,
} from "lucide-react";
import type { SidebarItem } from "@/types/Sidebar";

export const links: SidebarItem[] = [
  { href: "/", labelKey: "dashboard", icon: LayoutDashboard },
  { href: "/repositories", labelKey: "repositories", icon: GitFork },
  { href: "/organizations", labelKey: "organizations", icon: Building2 },
  { href: "/storage", labelKey: "storage", icon: HardDrive },
  { href: "/config", labelKey: "configuration", icon: Settings },
  { href: "/activity", labelKey: "activityLog", icon: Activity },
];
