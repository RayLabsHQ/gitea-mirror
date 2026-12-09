import * as React from "react";

export type Paths =
  | "/"
  | "/repositories"
  | "/organizations"
  | "/storage"
  | "/config"
  | "/activity";

export interface SidebarItem {
  href: Paths;
  /** Key in the "nav" messages. */
  labelKey: "dashboard" | "repositories" | "organizations" | "storage" | "configuration" | "activityLog";
  icon: React.ElementType;
}
