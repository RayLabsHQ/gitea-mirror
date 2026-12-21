import type { MembershipRole } from "./organizations";
import type { ActivityStatus } from "./Repository";

export interface FilterParams {
  searchTerm?: string;
  status?: ActivityStatus | ""; // repos, activity and orgs status; the Repositories page keeps several, comma separated (#580)
  membershipRole?: MembershipRole | ""; //membership role in orgs
  owner?: string; // owner of the repos
  organization?: string; // source organization of the repos
  destinationOrganization?: string; // resolved organization/owner on the destination
  sort?: string; // repository sort order
  hasOverrides?: "overridden" | "default" | ""; // repos with custom mirror options
  type?: string; //types in activity log
  name?: string; // name in activity log
  kind?: string; // kind of work in the activity log
  period?: string; // how far back the activity log goes
  problems?: string; // "1" for only what failed or needs a look in the activity log
  tab?: string; // tab of the Activity Log page
}
