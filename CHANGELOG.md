# Changelog

All notable changes to the Gitea Mirror project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Container images from GitLab** (#749, thanks @zwimer). Container images were copied from GitHub Packages only, and the switch was disabled for GitLab sources. A GitLab project's images are now copied too, every image in its container registry, each under the project's name: `registry.gitlab.com/timvisee/send:latest` becomes `<owner>/send:latest` on the destination, and the branch image `timvisee/send/master` becomes `<owner>/send/master`. The newest tags are the ones pushed last, as GitLab dates them, and Keep latest, Always copy, Skip tags, Only these images and Remove old tags work as they do for GitHub. A public project needs no token; a private one needs the source's token with `read_api`, or `read_registry` on a group or project access token. Scheduled syncs copy images again only when an image got a new tag or one moved. A self-managed GitLab that cannot list tags by when they were pushed has them read in name order and put in the order their images were built. See [Container images](https://gitea-mirror.raylabs.io/docs/configuration/#mirroring).
- **Your own repositories under your name with Preserve Structure** (#752, thanks @zwimer). Preserve Structure gives other people's personal repositories an organization with their owner's name, but put your own under the Gitea account Gitea Mirror signs in with, which for some is a separate bot account. **Your own repositories** in the Organization Structure card, set to **Their owner's name**, or `OWN_REPOS_IN_ORG=true`, puts yours in an organization with your source account's name too, created when needed. It is off by default, and a name that is the signed-in account itself stays there. **Review and move** moves the mirrors that already exist. See [Mirror strategies](https://gitea-mirror.raylabs.io/docs/configuration/#preserve).
- **Remove old tags** (#745, and the follow-up on #743, thanks @zwimer). Container image tags stayed on the destination once the settings stopped picking them: tags past Keep latest, tags a new Skip tags pattern matches, and every image a repository's Only these images leaves out. The new **Remove old tags** checkbox under Container images, off by default, deletes those tags on each sync, as long as GitHub still has the same tag pointing at the same image, which is what shows it was copied from there. Only images attached to the mirror, as the copy attaches them, are touched, and tags pushed to the destination some other way stay. The platform manifests of a deleted multi-platform tag are deleted with it unless another tag uses them, since Gitea and Forgejo keep them, layers and all, after the tag is gone. In the environment it is `PRUNE_OLD_CONTAINER_IMAGE_TAGS`; the token needs `write:package`, as for copying.
- **Only these images** (#743, thanks @zwimer). A repository whose project publishes several images, say a release image and a development one, got all of them copied once a classic token with `read:packages` let GitHub list them, with no way to leave one out. A new row under **Image names** in a repository's Mirror options, **Only these images**, copies only the images listed there when set to On, with or without a token, and not even the one named after the repository unless it is listed. It needs at least one name. Editing **Image names** or this option makes the next scheduled sync copy images again instead of waiting for a change on GitHub. See [Mirror options for one repository](https://gitea-mirror.raylabs.io/docs/repositories-and-organizations/#mirror-options-for-one-repository)
- **GitHub API use on the Sources card** (#740). Each GitHub source shows how much of its hourly REST and GraphQL budget is used and when each resets, from GitHub's `/rate_limit`, which costs nothing to read. It refreshes every minute while the page is open, turns amber at 80% and red when a budget is used up or the app is waiting for it. The numbers cover everything using the same GitHub account, as GitHub counts them. See [Sources](https://gitea-mirror.raylabs.io/docs/sources/#github-api-use).
- **Scheduled syncs skip what did not change** (#740). Every scheduled sync synced every repository in full: it asked the destination to pull and read every enabled kind of metadata from the source, even when nothing had happened since the last sync. Now each run first checks the source and syncs only what changed. A repository without a push is not asked to pull, and its issues, pull requests, discussions, releases and container images are copied only when they changed. A GitHub source answers for 50 repositories in one GraphQL request, from GraphQL's own budget, and a mirrored wiki is compared by its refs, like `git ls-remote`. Labels, milestones, advisories, the description and topics have nothing that says when they change, so every repository still gets a full sync about every seven scheduled syncs, between daily and every 30 days, at its own time so full syncs spread out instead of landing in one run. A part that failed runs again at the next sync instead of the whole repository, a failed repository syncs everything, and a change to what is mirrored or where syncs everything once. When the destination never ran a pull it was asked for, the next run asks again (#493). There is nothing to set; `SCHEDULE_SYNC_ONLY_CHANGED=false` turns it off if a release ever misses changes. **Sync** on the Repositories page always syncs everything. See [Automation](https://gitea-mirror.raylabs.io/docs/configuration/#automation).
- **Queued repositories show on the Repositories page** (#733, thanks @zwimer). After **Sync** or **Mirror** on many repositories, or during a scheduled run, only the few being worked on showed as syncing, and nothing told the rest apart from repositories that were done. Repositories waiting their turn now show **Queued**, a line beside the repository count says how many are in progress and queued, such as **2 in progress, 7 queued**, and clicking it lists them. **Queued** is also in the status filter. The line goes away when the run is done. A queued repository's Mirror, Sync or Retry button stays off until its turn. Also `GET /api/repositories/queue`. See [Search, filters and sort](https://gitea-mirror.raylabs.io/docs/repositories-and-organizations/#search-filters-and-sort).
- **Turning off Gitea's own schedule** (#731, thanks @zwimer). Force-push protection checks only the syncs Gitea Mirror runs, but Gitea and Forgejo also pull each mirror on their own every mirror interval, and a rewrite they pull first is never seen. A new switch under **Destructive Update Protection** sets every mirror's interval to `0h`, so only Gitea Mirror's checked syncs update them. It needs **Automatic Syncing** and applies while protection is on; turning either off gives the mirrors their interval back right away, not only at their next sync.
- **Issues and merge requests from GitLab** (#726, thanks @zwimer). GitLab sources mirrored the code, the wiki and LFS objects only: with GitLab as the only source the issue switches were disabled, and next to a GitHub source they were on but GitLab mirrors got no issues, without a word in the log. Issues with their comments, labels and milestones, and merge requests with their commits, changed files, comments, approvals and comments on lines of code, are now read from the GitLab API with the source's token, on gitlab.com and self-hosted GitLab alike. Merge requests become issues titled `[PR #n]` like pull requests, so issue #5 and merge request !5 both arrive. Files uploaded to them are copied with **Uploaded images and files** on, through the API on GitLab 17.4 and later and the web link before that. Confidential issues and internal notes are left out. The token needs `read_api`; without a token GitLab shows no comments, labels or milestones, so issues come across without them and the log says so once per repository. Releases are still not read from GitLab. Mirrors from Gitee and Git URL sources, which still have no issues to copy, now say so in the log once when issues or pull requests are turned on.
- **Issues and pull requests from Gitea, Forgejo and Codeberg** (#720, thanks @zwimer). Issues with their comments, labels, milestones and assignees, and pull requests with their commits, changed files, reviews and comments on lines of code, are now mirrored from Gitea, Forgejo and Codeberg sources too, not only from GitHub. They come out the same as GitHub's, with the instance's name in the text instead, as in `Originally created by @alice on codeberg.org`, and the same `[GH-ISSUE #n]` and `[PR #n]` titles. With **Uploaded images and files** on, files uploaded to those issues and comments are copied to the mirror too, and files attached without a link in the text are listed under **Attachments**. The switches under **Metadata to mirror** that were greyed out for these sources now work; security advisories, discussions and container images still need GitHub. Gitea and Forgejo want `read:issue` on the source token for this, even for public repositories: add it to the token, or the log says which scope is missing. See [What each source can mirror](https://gitea-mirror.raylabs.io/docs/sources/#what-each-source-can-mirror).
- **Change the log level without a restart** (#717, thanks @zwimer). The bug at the top of the Configuration page, beside the clock, shows the server log's level by its color and picks another one: `debug`, `info`, `warn` or `error`. It applies right away, so a sync that is running keeps going and its next lines follow the new level. Nothing is stored: the next start goes by `LOG_LEVEL` again, and environment seeding still does not apply to it. **Use LOG_LEVEL** goes back without a restart. The log says who changed the level and to what. Also `GET` and `POST /api/log-level`. See [Logs](https://gitea-mirror.raylabs.io/docs/deployment/#logs).
- **Renamed organizations and users are followed** (#714). An organization, or a user added like one, renamed on GitHub stopped importing under its old name, or imported the repositories of whichever account took the name next. Gitea Mirror now keeps the id GitHub gives each organization and user, which survives a rename, and compares it with the owner of the repositories it lists, so a normal run makes no extra request. When the name belongs to another account or to none, it looks the id up and the organization takes the new name: new repositories land under it, and existing mirrors stay under the old one until **Move**. When the account was deleted and someone else took the name, nothing is imported, the organization shows Failed with the reason, and its repositories are not mirrored or synced until that clears. See [Renamed organizations and users](https://gitea-mirror.raylabs.io/docs/repositories-and-organizations/#renamed-organizations-and-users).
- **The interface in seven languages** (#710, thanks @leoz86, whose Chinese catalog this started from). The web interface is now available in Simplified Chinese, German, French, Spanish, Russian and Brazilian Portuguese besides English. It follows the browser's language the first time, and the language button beside the clock in the header, or the picker under the login form, switches it; the choice is kept in a cookie for a year. Dates and times follow the language too. Logs, Activity Log messages, server errors, notifications and release notes stay in English, so they still match what people search for and paste into issues. The website's home page and use-case guides are translated as well, under `/zh-cn/`, `/de/`, `/fr/`, `/es/`, `/ru/` and `/pt-br/`; the docs stay English. Translation fixes are welcome, see `docs/TRANSLATIONS.md`. See [Language](https://gitea-mirror.raylabs.io/docs/configuration/#language)
- **Gitee as a source, in beta** (#713, thanks @leoz86). Repositories on gitee.com can now be mirrored like those on GitLab or Codeberg: your own and your organizations' repositories, private ones and stars, with releases and their files, wiki and LFS. Pick **Gitee** under **Add source** on the Sources card, or set `SOURCE_PROVIDER=gitee`. The token needs `projects`, `user_info` and `groups`. An organization's repositories need a token, since Gitee refuses to list them anonymously, so Gitee is not offered under **Public only** on the Organizations page. Issues and pull requests still come from GitHub only.
- **Move takes archived mirrors too** (#700, thanks @zwimer). **Move** left out mirrors archived after their source disappeared, so after a change of strategy or organization they stayed at the old place for good, since they never sync. Now they move with the others to where the settings put them. They keep their name, usually the `archived-<name>` the archiving gave them, even with **Use the source name** on, so they still read as archived and a new mirror of the same repository can take the source's name. Their links to files and answers are pointed at the new place during the move, since no sync would do it later.
- **Links follow a moved mirror** (#700, thanks @zwimer). A line comment links the file and line in the mirror, and a discussion's issue links its answer, both by the mirror's owner and name. After a move or rename, Gitea and Forgejo send the old address on only until another repository takes the old name or the old owner is deleted, and then those links opened nothing or the other repository. Now, when a sync finds the mirror somewhere else than where its links point, moved by **Move**, or renamed or transferred on Gitea or Forgejo, it edits those links to the new place. It lists the mirror's comments once and asks GitHub nothing. The first sync after updating checks each mirror that copies pull request comments or discussions once.
- **Container image tags per organization and repository** (#694, thanks @zwimer). **Keep latest**, **Always copy** and **Skip tags** for container images were global, so a project that tags its builds differently, say `stable` instead of `latest`, or a pile of `nightly-*` tags, could only be handled by changing every repository at once. They are now rows under Container images in the **Mirror options** dialog of an organization and of a repository, and a repository inherits from its organization, then the Configuration page. An empty box inherits; `0` in **Keep latest** copies only the **Always copy** tags. The rows, and **Image names**, are greyed out with the reason when container images are off for that repository or organization. Commas inside a `/.../` tag pattern no longer split it in this dialog, for these rows and the release tag rules. See [Mirror options for one repository](https://gitea-mirror.raylabs.io/docs/repositories-and-organizations/#mirror-options-for-one-repository)
- **An Images badge for repositories that only name container images** (#693, thanks @zwimer). **Image names** in a repository's Mirror options adds images to copy and overrides nothing, but setting it marked the repository **Custom**, like one that changes inherited options, and the **Custom options** filter listed it. Now such a repository shows an **Images** badge, which lists the names when you point at it, and the filter leaves it out. A repository that changes inherited options too still shows **Custom**, and its tooltip names the images.
- **The answer of a discussion links to its comment** (#683, thanks @zwimer). The issue of a mirrored discussion said `Answer: the comment by @bob (Mar 2, 2026)`, which can't tell two comments from the same day apart and gives nothing to click. Now "the comment" in that line links to the answer's comment on the mirror. The comment does not exist yet when a new issue is made, so the link is added once the comments are copied, in the same sync. Issues written before get the link the next time their discussion is synced: when it changes, on the weekly full pass, or right away with **Re-run Metadata**. That costs one listing of the issue's comments on the destination, once, and no GitHub requests.
- **Container images on the Storage page** (#679, thanks @zwimer). Copied container images take space on the destination too, and the Storage page left them out. Repositories that copy images now show them as a third part of each bar, an **Images** column in the table and a **Container images** card with the total and the number of images, and they count in the total. The size is read from the destination's package API after a sync that copied a new tag, and by **Refresh sizes**, which lists each owner's container packages once; a layer that several tags share counts once. Nothing is asked of GitHub. Accounts that do not copy images see the page as before. See [Storage](https://gitea-mirror.raylabs.io/docs/repositories-and-organizations/#storage)
- **Image names for container images** (#680, thanks @zwimer). Without a classic token with `read:packages`, Gitea Mirror only found the public image named after the repository, so a repository like `linuxserver/docker-mods`, whose image is `ghcr.io/linuxserver/mods`, got nothing. A repository's **Mirror options** now have **Image names** under Container images: the images listed there are copied along with the ones found, with or without a token, from the repository's owner on ghcr.io. See [Mirror options for one repository](https://gitea-mirror.raylabs.io/docs/repositories-and-organizations/#mirror-options-for-one-repository)
- **Copies of uploaded images and files** (#682, thanks @zwimer). Screenshots, videos and files dragged into a GitHub issue, pull request, discussion or advisory stayed on GitHub, so a mirror showed broken images once the repository or the upload was gone. **Uploaded images and files** under **Mirror Content**, or `MIRROR_UPLOADS=true`, now attaches each one to the mirrored issue or comment it appears in and links that copy instead. Private repositories' uploads are read with the source's token. Each upload is copied once, and text mirrored before the switch was turned on gets its copies on the next sync. Uploads larger than **Largest file** (`UPLOAD_MAX_SIZE_MB`, 25 MB by default) or of a type the destination does not accept keep their GitHub link. Off by default, and can be set per organization and per repository. The issue option that keeps or removes images, until now labeled **Copy images and attachments**, is now **Include images and attachments**, since it never copied anything. See [Configuration](https://gitea-mirror.raylabs.io/docs/configuration/#mirroring).
- **Support banner.** The bottom of the sidebar asks for a GitHub sponsorship, $25 once or any amount. Nothing is locked. **Not now** hides it for 15 days, and a new account sees it after its first week. **I've sponsored** asks GitHub, with the account's saved GitHub token, whether it has sponsored (private, past and monthly sponsorships count), then says thank you, hides the banner for good and puts GitHub's pink sponsor heart next to the version, which opens the thank-you again; another account's username can be checked against the public sponsor list. The first time the banner is due, the app makes this check once by itself, so a past sponsor is thanked instead of asked. Each account has its own banner. The **Need Help?** card became a **Documentation** link. See [What is the support banner in the sidebar?](https://gitea-mirror.raylabs.io/docs/faq/#what-is-the-support-banner-in-the-sidebar)
- **What's new after an update.** The first time an account opens the app on a new version, a dialog lists what changed in every release since the version it last saw, newest first, each with a link to its GitHub release. It shows once per account and is remembered on the server, so another browser does not show it again. A new account, including everyone on a fresh install, starts on the version it was made on and sees nothing; an account from before this release sees the current release's notes once. **What's new** in the account menu, or a click on the version at the bottom of the sidebar, shows the latest releases again. The notes ship inside the app, so nothing is fetched and it works offline.
- **Renamed and transferred repositories are followed** (from #661 and #644). A repository renamed or moved to another owner on the source was listed under its new name, which nothing tracked, so it was added a second time and, with automatic mirroring on, mirrored twice. Gitea Mirror now stores the id GitHub, GitLab and Gitea give each repository, which survives a rename and a transfer, and an entry whose id shows up under a new name takes that name and owner, keeping its mirror, settings and history. The Activity Log says what changed. The mirror keeps its name on the destination; rename it there to match and the next sync finds it. Cleanup also recognises a renamed repository by its id in the listing, instead of looking it up again by its old name. The id costs no extra requests: it comes with the listings, and repositories added earlier get it the next time a listing names them. See [Renamed and transferred repositories](https://gitea-mirror.raylabs.io/docs/repositories-and-organizations/#renamed-and-transferred-repositories)
- **Add a GitHub user like an organization** (#644, thanks @MajMcCloud, whose #661 this is based on). The Add dialog on the Organizations page now also takes a GitHub user, by name or profile URL, and adds the public repositories the user owns. The user's card shows a **User** badge instead of a role and works like an organization's: Mirror, Sync, mirror options, Skip forks, destination, source pin, ignore and delete, and the user's new repositories are found the same way. Under the Preserve and Mixed strategies they go to an organization named after the user. The account a source connects with is refused, since its repositories are imported already. Also `POST /api/sync/organization` with the user's name, and the MCP `add_organization` tool. A new MCP tool, `sync_organization`, does what **Sync** does for an organization or a user. The organizations CSV has a new `kind` column. See [Adding a GitHub user](https://gitea-mirror.raylabs.io/docs/repositories-and-organizations/#adding-a-github-user)
- **Branches to watch** for force-push protection (#657, thanks @zwimer). Smart and Block & Approve watched every branch, so on a repository where people force-push their own branches, each rewrite took a snapshot or held the sync, and with five snapshots kept per repository a few of them pushed out the one that saved the default branch. **Branches to watch** under the mode tiles, or `PRE_SYNC_BACKUP_BRANCHES=default`, makes only a rewrite or deletion of the default branch count. The default branch is read from GitHub at each sync, and the mirror's own default branch is watched too, so the old one still counts after the default moves. In both settings, a deleted branch whose last commit is on the default branch, like a feature branch deleted after its pull request was merged, no longer takes a snapshot or holds the sync, since nothing is lost. That costs one GitHub request per deleted branch, once. See [Force-Push Protection](https://gitea-mirror.raylabs.io/docs/force-push-protection/#branches-to-watch).
- **Public container images without a packages token** (#633, thanks @zwimer). Container images needed a classic GitHub token with `read:packages`, even for public images, because only GitHub's packages API said which images belong to a repository. Public images pull without any token, so with a fine-grained token, a GitHub App or no token the app now copies the public image named after the repository (`ghcr.io/<owner>/<repository>`), taking the newest tags from the order ghcr.io lists them, which is the order they were pushed. The log says so once instead of warning. A classic token with `read:packages` still finds every package, private ones and other names included. Signature and attestation tags (`sha256-<digest>.sig`) no longer count toward **Keep latest** or get copied.
- **Pull request comments and reviews** (#630, thanks @zwimer). Mirrored pull requests now get their comments, their reviews and their comments on lines of code, like mirrored issues get their comments. A line comment names the file and line with a link to it in the mirror and quotes the last lines of the diff. The new option **Copy comments and reviews** under Pull Requests is on by default and can be set per organization and repository. Pull requests mirrored before get their comments in the next sync, which goes through all pull requests once, at about one GitHub request each. The Pull Requests tooltip on the Configuration page no longer promises a diff preview
- **Discussions** (#632, thanks @zwimer). A repository's GitHub discussions can now be mirrored too, off by default: turn on **Discussions** under **Metadata to mirror**, or set `MIRROR_DISCUSSIONS=true`. Gitea and Forgejo have no discussions, so each one becomes an issue titled `[GH-DISCUSSION #n]` and labeled `discussion`, `category: <name>` and the discussion's own labels, with its comments and replies, the accepted answer named, and closed when the discussion is. Later syncs read only the discussions that changed. Discussions come from GitHub's GraphQL API, which has its own hourly limit: when it runs out, only discussions wait, and the next sync goes on where the last one stopped. They need a GitHub source with a token or a GitHub App with the Discussions permission.
- **Log lines name their repository** (#652, thanks @zwimer). Several repositories sync at once and their lines mix, and many messages only said "PR #18174" or a short name. Lines written while a repository is mirrored or synced now carry it after the level, as in `WARN  [bar/foo] [Pull Requests] Could not sync PR #18174 in full`, unless the message names it already. GitHub request lines keep naming the request path, so `grep -F 'bar/foo'` finds everything about one repository.
- **Container images** (#633, thanks @zwimer). The images a repository publishes to GitHub Packages can now be copied into the destination's container registry, off by default: turn on **Container images** under Mirror Content, or set `MIRROR_CONTAINER_IMAGES=true`. The copy is exact (every platform, attestations, the same digests), copies the newest three images and `latest` unless told otherwise (**Keep latest**, **Always copy**, **Skip tags**, or `CONTAINER_IMAGE_LIMIT`, `CONTAINER_IMAGE_KEEP_TAGS`, `CONTAINER_IMAGE_SKIP_TAGS`), sends only the layers the destination lacks, and attaches each package to its mirror. It needs a classic GitHub token with `read:packages` and a destination token with `write:package`. Nothing is deleted from the destination.
- **Log times in your time zone** (#646, thanks @zwimer). Log lines, and times inside messages such as "rate limited until" or "next sync at", were always in UTC. Set `TZ` to a time zone name, such as `TZ=Europe/Berlin`, and they show the local time with its offset, for example `2026-12-02T02:33:06.965+01:00`, so a pasted log still says which moment it means. Better Auth's own lines follow it too. Unset, nothing changes. A name the app does not know keeps UTC and the log says so. Schedules keep their own time zone (`SCHEDULE_TIMEZONE`). GitHub's rate limit message is also cut after its first sentence; the rest was a support note, a request ID and links. See [Logs](https://gitea-mirror.raylabs.io/docs/deployment/#logs)
- **Incomplete pull request issues are completed later** (#629, thanks @zwimer). When GitHub did not give a pull request's details, its issue got the short version (a link, the state and the description) and kept it until the pull request changed on GitHub. These issues are now tried again on every sync, even when nothing changed, until GitHub answers, and **Sync** on the repository tries right away. When only the commits or the changed files are missing, the issue gets everything else and that section says it is missing, instead of falling back to the short version; it is tried again the same way. Incomplete issues read `**Original Pull Request:**` on their link line, complete ones `**Original PR:**`. Each try costs up to three GitHub requests per pull request, and after each pass the log says how many were completed and how many are still incomplete. See [Pull requests become issues](https://gitea-mirror.raylabs.io/docs/architecture/#pull-requests-become-issues)
- **Pull request issues carry the pull request's labels** (#631, thanks @zwimer). Mirrored issues had their GitHub labels, but a mirrored pull request only got `pull-request`. Its own labels are now set next to it, and labels Gitea does not have yet are created with their GitHub color. Pull requests mirrored before get their labels on the next full pass, without extra GitHub requests. As on issues, the labels on the mirror follow GitHub, so a label added only in Gitea is removed
- **Size limit for starred repositories** (#637, thanks @eliasfloreteng). Starring a big project such as a browser or a kernel rarely means you want a backup of it, and with starred repositories on, a few of them could fill a small host. **Size limit** under starred repositories on the Configuration page, or `STARRED_MAX_SIZE_MB`, sets a limit in MB. Starred repositories above it are not imported, and ones imported before it was set are left out of auto-mirroring and **Mirror All** but can still be mirrored one at a time. The size is the packed git size GitHub reports. Empty means no limit, and mirrors that already exist keep syncing. See [What a scheduled run does](https://gitea-mirror.raylabs.io/docs/advanced/#what-a-scheduled-run-does).
- **Several statuses at once** in the Activity Log's status filter (#611, thanks @zwimer). It is the same checkbox list as on the Repositories page, with **Select all** and **Clear**, so it can show Failed and Warning together, or everything except Synced. Each status shows how many entries have it. The chips at the top add their status to the filter, and a second click takes it out. The address keeps the choice as `?status=failed,warning`; links with a single status still work. When the chips and the filters do not fit on one line, the filters move to a line of their own instead of breaking in the middle
- **Log level** (#603, thanks @zwimer). The server log showed every GitHub request and every release, issue and pull request each sync looked at, so once setup was done it ran to thousands of lines an hour and real problems got buried. `LOG_LEVEL` picks `debug`, `info`, `warn` or `error`. Unset, it is `auto`: everything for the first day after the first account is created, then `info`, which says what happened (syncs, mirrors, releases and files added, cleanup actions, warnings and errors) and leaves the step by step detail to `debug`. Existing installs are past their first day, so their log gets shorter right after the upgrade, and the log says so. `LOG_LEVEL` is read when the app starts and never stored, so environment seeding does not apply. The compose files now also cap Docker's log for the container at three files of 10 MB; Docker keeps it forever otherwise
- **Time and level on every log line.** Lines now start with the time in UTC and `DEBUG`, `INFO`, `WARN` or `ERROR`, for example `2026-11-28T17:58:36.123Z INFO  [Scheduler] Starting scheduler service`, so `grep -E ' (WARN|ERROR) '` lists the problems and a pasted log shows when things happened. The level is colored when the log goes to a terminal; `FORCE_COLOR=1` turns color on for a log viewer that shows it, `NO_COLOR=1` turns it off. If something of yours reads the log and expects lines to start with the message, it needs updating. Lines whose level did not match what they said were moved: retries, fallbacks, interrupted jobs and repaired migrations are now `WARN` (they were plain lines, so `LOG_LEVEL=warn` would have hidden them), and startup and shutdown steps are `DEBUG`, which cuts a start and stop from 50 lines to 27
- **Export settings** downloads the settings as a JSON file (#587, thanks @zwimer). It holds the sources, every setting on the Configuration page, the organizations with their choices, and the repositories that have a choice of their own (ignored, their own destination or their own mirror options), so a new instance can be set up the same way. Tokens, passwords, secrets, GitHub App keys, webhook URLs and run state such as sync status and run times are left out. Keys and lists are sorted and nothing depends on when the file was made, so it diffs cleanly in git. The button sits at the top of the Configuration page; scripts can use `GET /api/config/export`, with `?repositories=all` to list every tracked repository
- **Import settings** reads that file back in (#587, thanks @zwimer), so an export is a backup you can restore. Pick the file and a preview lists what would change before anything is saved: the settings, the sources to add, and the organizations and repositories whose choices differ. Only what the file holds changes, and importing the same file twice is safe. Tokens are never read from the file: saved tokens stay, a token whose address the file moves to another host is cleared, and new sources that log in are added turned off until their token is entered. Organizations and repositories the instance has not imported yet are listed, so on a new instance you enter the tokens, run Import repositories and import the file again. A locked destination only moves when confirmed. Also `POST /api/config/import`. Sources in the exported file now keep the order they were added in, and the first source's connection is no longer repeated under `githubConfig`
- **Pre-releases with assets** caps how many of the releases that get assets may be pre-releases (#588, thanks @zwimer). Projects that publish a run of release candidates before each major release put a changelog in every candidate, so dropping old pre-releases loses those notes, while keeping all of them with their builds can fill a disk. **With assets** in the **Pre-releases** row keeps assets for the newest N pre-releases only; older pre-releases are still mirrored with their notes and tag, and their places with assets go to the next older releases. With the asset limit at 8 and this at 3, the three newest pre-releases and the five newest stable releases get their files. Empty keeps the old behaviour, `0` gives no pre-release assets, and **Remove old release assets** deletes the attachments of pre-releases past it. It can be overridden per organization and repository, and set with `RELEASE_PRERELEASE_ASSET_LIMIT`. The release numbers on the Configuration page now sit in one table under **Releases & tags**, with **Keep latest** and **With assets** columns and rows for all releases and pre-releases; the **Pre-releases** and **Remove old release assets** switches became checkboxes in it. The per organization and repository **Mirror options** dialog uses the same words: **Releases to keep**, **Releases with assets**, **Pre-releases to keep** and **Pre-releases with assets**
- **Move mirrors to match your settings** (#550, thanks @zwimer). A changed strategy, organization destination or starred setting only applied to new mirrors, so mirrors made earlier stayed in their old place for good. The Organization Structure card now says when some mirrors are not where the settings put them, and **Review and move** shows, before anything changes, what will move where, what is blocked and why (name taken, a person's account, a reserved name, missing rights, or the mirror not found), and what is left out. **Use the source name** gives moved mirrors their source repository's name when it is free; a move never makes up a name. The move checks each mirror again right before moving it, records where it is after every step, and can be closed and followed from the card. Gitea and Forgejo destinations only. Also through `/api/placement/summary`, `/api/placement/preview` and `/api/placement/run`
- **Several statuses at once** in the Repositories page's status filter (#580, thanks @zwimer). The filter is now a list of checkboxes with **Select all** and **Clear**, so it can show Mirrored, Syncing and Synced together, or everything except Imported. Each status shows its count. The address keeps the choice as `?status=mirrored,synced`; links with a single status, and the parameter repeated, still work
- **Two-factor authentication** with an authenticator app (#552, thanks @zwimer). In the account menu, **2FA** > **Set up** sets it up with a QR code and gives ten backup codes to save; once it is on, the item shows a switch that turns it off. Logging in with a password then asks for the app's code, or a backup code, with **Trust this device for 30 days** off by default. Wrong codes are limited per login and lock code entry for 15 minutes after ten in a row. It covers the email and password login; SSO, header auth and API keys are unchanged. `bun run disable-2fa -- --email=...` turns it off for someone who lost both the phone and the codes. Built on Better Auth's two-factor plugin
- **Wait before acting** for repository cleanup (#549, thanks @zwimer). A deleted repository sometimes comes back, so the Repository Cleanup card can now wait a number of days before archiving or removing a repository whose source is gone. The first check that finds the source gone records the time; if the source comes back during the wait, nothing happens and the count starts over, and a failed lookup neither starts nor resets it. Run now lists the waiting repositories with the day they will be acted on, and with cleanup notifications on, a heads-up names them and that day when the wait starts. Also `CLEANUP_ORPHANED_REPO_GRACE_DAYS`. `0`, the default, acts right away as before
- **Repository cleanup** notifications (#554, thanks @zwimer). A new switch under Notification Events sends one notification per cleanup run listing the repositories it archived or removed because their source is gone, and any it could not handle, so a mirror no longer changes without a word. It says whether the destination was changed or only gitea-mirror's own list. Dry runs and the `skip` action send nothing, and an archived repository is reported once. Off by default. Webhooks get the new type `repo_cleanup`
- **Security advisories** can be mirrored (#561, thanks @zwimer). Gitea and Forgejo have no advisories of their own, so with the new **Security advisories** option under **Metadata to mirror** each published GitHub security advisory becomes an issue on the mirror, labeled `security-advisory` and titled with its GHSA id, carrying the severity, CVE, weaknesses, affected and patched versions, credits and the advisory's text. It is updated in place when the advisory changes and closed if the advisory is withdrawn. Draft and triage advisories are never mirrored, even when the token can see them. It needs a GitHub source, costs one request per repository and sync (free when nothing changed), can be overridden per organization and repository, and can be set with `MIRROR_SECURITY_ADVISORIES`. Off by default
- **Pre-release limit** caps how many of the mirrored releases may be pre-releases (#560, #538, thanks @zwimer and @MajMcCloud). A project that publishes a build every night filled the release limit with nightly builds, so its stable releases never reached the destination, and turning pre-releases off dropped the nightly builds entirely. With pre-releases on, **At most** under the switch keeps the newest N pre-releases and gives the other places to the newest stable releases, looking up to 1,000 releases back and stopping as soon as the places are filled. `0` keeps no pre-releases, and empty keeps the old behaviour. Pre-releases past the limit are removed from the destination on the next sync, the newest kept. It can be overridden per organization and repository, and set with `RELEASE_PRERELEASE_LIMIT`
- **Same as other repos** for starred repositories (#551, thanks @zwimer). The starred destination offered a dedicated organization or **Preserve source owner**, and the second put each starred repository under its GitHub owner's name even with the single organization strategy, while its description suggested it followed the strategy. The new option places starred repositories like any other: the mirror strategy, an organization's destination and a repository's own destination, which can now be edited for them. A starred repository whose name is already taken in that place gets the owner's name added, as in the dedicated organization. The two existing options now say what they do. `STARRED_REPOS_MODE=follow-strategy` sets it, and an unknown value in that variable is now ignored instead of stored
- **Run now** buttons on the Database Maintenance and Repository Cleanup cards of the Automation tab (#547, thanks @zwimer). Database maintenance trims the activity log right away and says how many entries it removed. Repository cleanup checks the sources right away instead of at the next check, shows its progress and outcome in the card's footer with the repositories and any errors one click away, and asks first when its action would change anything. Database maintenance can also be run with `POST /api/cleanup/maintenance`
- **Auto-import new repositories** switch on the Automation tab (#541). Auto import could only be turned off with `AUTO_IMPORT_REPOS=false`, although the docs described a switch for it. It sits next to Auto-mirror new repositories, and when it is off, scheduled syncs and the run after startup only update the repositories you already have
- `ENVIRONMENT_SEEDING` decides whether environment variables are copied into the settings (#541). They were only copied when `GITHUB_USERNAME`, `GITHUB_TOKEN`, `GITEA_URL`, `GITEA_USERNAME` or `GITEA_TOKEN` was set, so keeping tokens on the Configuration page meant giving up variables such as `AUTO_IMPORT_REPOS`. `true` copies them without any of those five, `false` never copies them, and leaving it unset keeps the old rule
- `GITLAB_PAGE_SIZE` sets how many projects a GitLab listing asks for at a time, from 10 to 100 (#506). Listings start at 100 and drop to 50, 20, then 10 when a page times out, so a slow GitLab paid about 30 s per step on every import and scheduled run. Setting it lower starts there instead; the step down still runs below it. Anything outside 10 to 100 is ignored with a warning
- **Git URL source** (beta) mirrors any repository that can be cloned over http(s), for hosts with no API this app knows, such as cgit, gitweb, Gitflic or kernel.org (#514, #508). Connect the host as a source on the Configuration page, with a username and password only if it asks for a login, then add repositories one at a time by pasting their clone URL on the Repositories page. Branches and tags are mirrored. There is nothing to list on such a host, so there is no import, no organizations or stars, no releases or issues, and cleanup never treats these repositories as deleted upstream. Force push detection needs the GitHub API, so use the Always Backup snapshot strategy for these. SSH remotes are not supported
- **Stalled sync warning** (#493). Gitea and Forgejo answer a mirror sync request by queueing it, and say OK before it runs, so a stuck mirror queue looked like a working sync: gitea-mirror kept reporting syncs while Gitea fetched nothing, and new releases waited on tags that never arrived. Each sync now compares Gitea's last mirror run with the one it saw before the previous request. When a request has gone unrun for over an hour, the Activity Log gets a warning for that repository that points at Gitea's mirror queue, and a notification goes out through the **Sync errors** switch, at most once every six hours per user. It reads the repository lookup the sync already makes, so it costs no extra requests
- **Issue filters** narrow issue mirroring (#491). A state filter creates only open or only closed issues; an issue that is already mirrored keeps following GitHub, so closing it there still closes the copy. Comments can be skipped, which also skips the comment listing for each issue, and images, videos and attached files can be left out of issue bodies and new comments, replaced by `[media omitted]`. All three sit under the metadata options and can be overridden per organization and repository. With media off, mirrored issue bodies lose their media as they are next synced; comments already mirrored stay as they are. Changing the state filter runs a full issue pass on the next sync
- **Refresh sizes** on the Storage page measures every mirror now instead of waiting for its next sync, so the page fills in on a fresh install. It only reads the destination: one repository listing per destination owner, the single repository GET for a mirror the listing does not have, and the release listing of repositories that mirror releases. It runs in the background with its progress on the button (`POST /api/storage/refresh`)
- **Remove old release assets** brings the attachments of older releases under a release asset limit. Turning the limit on, or lowering it, used to leave every file uploaded earlier in place, so the limit only held for the future. With the switch on, a kept release past the newest N releases that get assets loses its attachments on the next sync; the release, its notes and its tag stay, and a release whose attachments cannot be listed is left alone. It is a global setting (`PRUNE_OLD_RELEASE_ASSETS`, off by default) because it deletes files from the destination, while the limit it works with stays configurable per organization and repository
- **Destination filter** on the Repositories page lists repositories by where they mirror to, worked out the way the mirror does it: the starred organization, the repository's own destination, its organization's destination, then the mirror strategy (#492). The Organization column names that same destination now. It used to work it out in the browser and got some cases wrong, such as personal repositories under the mixed strategy, which it showed under the Gitea user instead of the organization they mirror into

### Security
- **A mirror turns private when its source does** (GHSA-xwcj-2r6m-pxrh, thanks @tiennm99). A repository's visibility was stored once, when it was imported. If it was public then and made private later, its mirror stayed public and kept receiving the now private commits, so anyone who could read the destination could read them. Each scheduled run now notices repositories that turned private, from the listing the import already makes or one listing of the source when auto import is off, and makes their mirrors private right away, ignored repositories included. Every sync checks again before it pulls, and when the destination refuses the change the sync stops and says why. A repository that no listing named in the last hour is asked for at its source, before a sync and before a new mirror is created. GitHub and GitLab destinations get the same checks before a push. The Activity Log shows a **Made the mirror private** entry. It only goes one way: a mirror is never made public, and a mirror of a private repository that you made public by hand becomes private again at its next sync. See [Visibility](https://gitea-mirror.raylabs.io/docs/destinations/#visibility).
- **A new source token reaches the existing mirrors** on Gitea 1.27 and later. A pull mirror kept the token it was created with, so after a source's token was replaced with one that sees less, Gitea could still pull a repository the new token could not read, including one that had turned private, while the check above took the source's "not found" as public. The app now records when a source's token changes, including a source deleted and added again, and gives the new token to that source's mirrors right away, and at a mirror's next sync or scheduled run when that failed, so there is no need to enter it in each mirror's settings by hand any more. Mirrors made before this version get the current token once, so a token replaced before the upgrade is covered too. Forgejo and older Gitea cannot take a new token through the API; there, a mirror whose repository the new token no longer finds is made private, and a token replaced before this version is not known. See [When a token changes](https://gitea-mirror.raylabs.io/docs/tokens/#when-a-token-changes).
- **A leftover test endpoint is removed.** `POST /api/cleanup/auto` started the hourly activity log cleanup for every account that had it turned on and due, and any signed-in account could call it. Nothing in the app used it, and it could only remove entries that were already past their retention. **Run now** on the Database Maintenance card does the same for your own account.
- A failed **Mirror** request no longer writes the request headers to the log. They included the session cookie or API key of whoever clicked it, so anyone with the log could act as that account until the session ended or the key was revoked. The error is one line now
- Only the instance owner can create OAuth applications. Any signed-in account could create one through the auth library's own endpoints and give it a familiar name and its own redirect address; anyone who approved it on the real consent page handed that account a token for their own account. Creating, registering, listing, changing and deleting applications now answer 403 for other accounts, the same rule as SSO providers. Deleting an application also ends the tokens it was given, where it used to leave them working until they expired, and the owner can now remove an application another account made. Applications made by other accounts in earlier versions are listed for the owner to check
- Only the instance owner, the first account created, can manage SSO providers (GHSA-c6c2-hr73-h7hw, thanks @naroSEC and @lml20000827). Any signed-in account could add a provider for another user's email domain, sign in through its own identity provider with that user's email, and be linked into their account, the admin's included. Providers apply to the whole instance, so adding, changing and removing them is now refused for everyone else, also through the SSO plugin's own endpoints, and the owner sees every provider. Providers that another account added earlier stop working for sign-in until the owner edits and saves them; the panel marks them. Accounts with a sign-in linked through one of those, or through a provider that has since been deleted, are signed out once on upgrade, their OAuth tokens are deleted and their API keys turned off, which ends any access gained this way; the keys stay listed so you can check them. The OAuth applications API (`/api/sso/applications`) is owner-only too, except looking up the one application a consent screen asks about.
- Saved tokens and secrets can no longer be read back. `GET /api/config` and `GET /api/sources` returned the source and destination tokens, the ntfy, Apprise and Gotify tokens and the webhook signing secret decrypted, so anything that could read settings, a read only API key included, could copy them. They now come back empty, with `hasToken` (`hasSecret` for the webhook signing secret) saying whether one is saved, and sources leave `token` out. An empty field still keeps the saved value and a new one replaces it; the optional ntfy token and webhook signing secret get a **Remove** button, which sends `null`. Test buttons use the saved token when the field is empty. Scripts that read tokens from these endpoints need to keep their own copy
- A saved token is only sent to the address it was saved for: the same scheme, host and port. Pointing the destination, a source or a notification service at another host, another port or plain http without entering a new token is refused with a message saying so, where it used to send the saved token to the new address. The webhook signing secret is never sent anywhere, so it stays when the webhook URL changes
- Signing in through SSO no longer creates an account for anyone the identity provider knows. Email sign-up closes once the first account exists, but SSO kept creating accounts, so with Google as a provider any Google account could get in. Once an account exists, SSO now only creates one when the email belongs to the provider's Email Domain; `AUTH_ALLOW_SIGNUP=true` lets anyone in, as it does for email sign-up
- An SSO sign-in is no longer linked to a local account from another domain. When the identity provider said the email was verified, the sign-in was linked to the local account with that email whatever the provider's Email Domain, so someone who could get that email at the provider could take over the account. Linking now only happens for emails in the provider's domain, as the docs already said

### Changed
- **Images of one repository share their layers on the destination** (#749). Gitea and Forgejo keep layers per image, so a repository with several images on the same base, like a GitLab project's branch images, downloaded and sent every shared layer again for each image. A layer another image of the repository already has on the destination is now mounted into the next one instead, which the registry API allows without sending it. In a test with `timvisee/send`, three branch images sent 168 MB instead of 543 MB.
- **Image names says when it is needed** (#742, thanks @zwimer). Its help said the names are copied along with the image named after the repository, which left open whether they matter with a classic token. The new **Only these images** row now says which images are found automatically: the ones GitHub links to the repository when the token has `read:packages`, otherwise the public image with the repository's name, so only names GitHub does not link are needed. The names are not ignored with a token, so the row stays editable. For a repository from GitLab, Gitea, Gitee or a Git URL, the dialog's rows that cannot apply are now greyed out with the reason: discussions and security advisories, which only GitHub has, container images, which only GitHub and GitLab have, and issues or releases where that source has none to read. Syncs already left them out. An organization's dialog does the same when it has one source.
- **Scheduled syncs run at most once an hour** (#740). A schedule that runs more often, like `30m` or `*/15 * * * *`, runs hourly, and the log says so once. `SCHEDULE_ENABLED=true` without an interval now means daily at 22:00, like a schedule turned on in the app, instead of hourly. `SCHEDULE_ONLY_MIRROR_UPDATED` and `SCHEDULE_UPDATE_INTERVAL`, which skipped repositories by when they were last mirrored rather than by what changed on the source, no longer do anything, and the log says so while one is set. A sync sends the mirror interval to Gitea only when it holds another one.
- **Always copy brings the image's other tags** (#732, thanks @zwimer). A tag under **Always copy** was copied alone, so with `latest` there the mirror had `latest` but not `12.4`, the same image under its version, and pulling by version needed `ghcr.io` again. With a classic token with `read:packages`, the image a kept tag names now comes with its other tags, skipped ones left out, and it counts toward **Keep latest** only when it is one of the newest. When that image is older than the newest ones, up to 500 versions are read to find it. Without a token the registry has no list of an image's tags, so the named tag still comes alone.
- **Environment variables apply when they change, not on every start** (#723). A seeded variable that was set used to be written into the settings on every start, so a restart undid whatever was changed on the Configuration page, and a docker-compose.yml with defaults kept putting them back. Now the database is the source of truth: a variable is written on the first start that has it, and after that only when its value changes. Change a setting in the UI and it stays; edit the variable and restart, and the new value replaces it once. Removing a variable changes nothing. To tell what changed, Gitea Mirror keeps an HMAC-SHA256 of each value it applied, keyed with the encryption secret, never the value itself. The first start after upgrading writes every set variable once, as before. The `PRE_SYNC_BACKUP_*` variables, which never replaced saved settings, now apply when their value changes too.
- **Shorter dates.** The Activity Log, the Dashboard's recent activity and the Last run and Next run lines on the Configuration page wrote the month in full, as in "December 8, 2026 at 09:57 PM", which pushed the run times onto two lines. The month is now abbreviated, in the order your browser's locale writes dates: "Dec 8, 2026 at 09:57 PM" in the US, "8 Dec 2026, 21:57" in the UK, "8. Dez. 2026, 21:57" in German. The run times sit on one line wherever the card is wide enough for them in your language. The Activity Log's CSV export writes timestamps as ISO 8601 (`2026-12-08T16:27:00.000Z`) instead of the display date, whose comma split the first column in two.
- **What keeps failing is tried less often** (#701, thanks @zwimer). A pull request issue GitHub did not give everything for, an issue or pull request that failed, and an upload that could not be copied were tried again on every sync, so with hourly syncs one that kept failing cost the same requests 24 times a day. Now each one waits before its next try: an hour after the first failure, then twice as long each time, at most a day. One that changes on GitHub is tried right away, and **Re-run Metadata** tries everything at once. A sync where something only waits says so at debug instead of warning again.
- **The Docker image is half the size and has no known OS vulnerabilities.** The runtime moved from Debian to Wolfi, a minimal distribution that follows upstream releases closely: Bun is the same build, and git comes from Wolfi (2.56.1 instead of Debian's 2.47.3). Debian's git brought perl and expat along, and Debian had no fix for the high CVEs in git, expat and util-linux; trivy now finds no OS package CVEs, against 67 high in v3.69.0. The image is 150 MB to download instead of 307 MB (484 MB on disk instead of 895 MB): astro's build tools (vite, rolldown, esbuild, lightningcss, babel, tailwind, the .astro compiler) and the musl copies of native packages are no longer shipped, since the step that deleted some of them ran after they were already in the image. `git-lfs` is gone too: Gitea and Forgejo fetch LFS objects themselves, and nothing in the app ran it. The image keeps a shell, wget and sqlite3, so compose healthchecks, `docker exec` and the backup commands in the docs work as before. An image built from the old `update-ca-certificates` example in the CA certificates docs fails to build: copy the certificates into `/app/certs` instead. See [Custom CA certificates](https://gitea-mirror.raylabs.io/docs/ca-certificates/#baking-the-certificate-into-an-image)
- **Pull requests and issue comments cost far less of GitHub's hourly budget.** Each new or changed pull request took four or five REST requests (its details, commits, changed files, timeline and line comments) and each issue with comments one more, so the first pass over a repository with thousands of pull requests could use the whole 5,000 an hour for several hours and hold up every other sync. They are now read through GitHub's GraphQL API, which has a budget of its own: 20 pull requests with all of that for about 7 points, or the comments of 50 issues for about one. REST still reads what GraphQL cannot, such as everything on a source without a token, an item with more comments than one query reads, or the rest of a pass once GraphQL's budget is used up. What is written to the mirror is the same.
- **No more purple on the Configuration page.** Switches, the selected option cards, badges and a few buttons there were indigo, a color nothing else in the app or on the website uses. They now use the app's own black and white: a switch that is on is dark (light in dark mode), a selected card gets a dark border, a filled icon and its check mark, **Add provider**, **Create key**, **Import repositories** and **Review and move** are regular buttons, and **Send test** is an outline button. The dashboard's **View all** links and the time format check mark follow. Color stays where it means something: the status colors, the syncing tone in the activity lists, the Storage page's bar and the role and type dots
- **No more purple on the Storage page.** The Git + LFS part of the bars was indigo; it now uses the same black and white as the rest of the app (dark in light mode, light in dark mode). Release assets stay amber, so the two parts of a bar are still easy to tell apart. The **Total stored** card now says "Your mirrors, not the whole destination" without the count, which the **Measured** card already shows, and the **Measured** card says "The rest at their next sync" when some mirrors have no size yet, so on a laptop screen each card fits on one line and the four cards keep the same height
- **Sources and the destination card line up** on the Connections tab. With one or two sources, the Sources card stopped well above the end of the destination card beside it. Side by side the Sources card now takes the destination card's height, with **Import repositories** at the bottom, and a longer list scrolls inside it. While a source is being added or edited, the card grows to fit the form. On a phone the cards stack as before
- **Settings rows stack on phones** (#639). A row with a dropdown, a number box or a button beside its label now puts the control under the label and description on a narrow screen, so the text keeps the full width. Switches stay on the right at every width, and a row with both keeps the switch beside the label and puts the dropdown underneath.
- The Docker image's arm64 half is built on an arm64 runner instead of under QEMU on an amd64 one. Under QEMU, `bun run build` took 54 seconds instead of 6, and every few days it hung until the job hit its 25 minute limit. Both platforms now build at the same time on their own runners, and a short job joins them under one set of tags
- **Bun 1.4.5** in the Docker image, the Nix package and CI, up from 1.3.14 in Docker and 1.3.1 in the Nix build. Bun 1.4.5 is a security release (its SQLite, BoringSSL, c-ares and HTTP parser updates), and 1.3 gets no more fixes. Bun 1.4 checks certificates more strictly, so private CAs were tested in seven shapes. One stops working: a CA certificate with no extensions at all, as the old `openssl x509 -req -signkey` recipe makes, fails with `unsupported certificate purpose`. Signing that CA again with its own key and `CA:TRUE` fixes it without touching the server certificates; the [CA certificates page](https://gitea-mirror.raylabs.io/docs/ca-certificates/#troubleshooting) has the command. One starts working: the self-signed certificate Gitea's `gitea cert` command makes, trusted directly. Bun 1.4 also stopped caching DNS lookups, so the address check that runs before every request to a source would have sent one DNS query per API call; it now keeps each name's addresses for 30 seconds, as Bun 1.3 did. A lookup that finds nothing is not kept. The Nix package also reports its real version now instead of 3.14.1, builds against current nixos-unstable (its `flake.lock` was from October 2025), and no longer lists Intel Macs, which nixpkgs dropped and which never built
- The Repository Cleanup card puts the destination switch right under the action and names it after it: **Archive on the destination too** or **Delete from the destination too** (#601, thanks @zwimer). It sat below Wait before acting as **Apply to the destination too**, which read like a separate setting and made it look as if the action only happened with it on. Off, the action still happens, in gitea-mirror's own list only
- The Storage page says it counts only the mirrors gitea-mirror manages, at the size the destination reports for each (#599, thanks @zwimer). **Total stored** read like the whole destination, whose data folder also holds its database, search indexes, wikis and repositories gitea-mirror doesn't manage
- GitLab and Gitea / Forgejo sources (Codeberg included), the Forgejo destination and Git LFS mirroring are no longer marked beta. They have had three months of use and fixes since they shipped (#440, #506 and others). The Git URL source, which arrived in 3.52, and the GitHub and GitLab push destinations, which overwrite the copy on every sync, keep their BETA pill
- A change on the Configuration page that leaves mirrors out of place now brings up a bar at the bottom of the page saying how many, with **Review and move** and **Not now** (#550). The count was only in the Organization Structure card's footer, which on a laptop sits below the fold while you pick a strategy, so nothing said the change touched existing mirrors. The bar shows wherever the page is scrolled, follows a move started from it until it ends, and **Not now** puts it away until the next change. It stays down when the change failed to save. Mirrors that were already out of place when the page opened are still shown in the card only
- The Configuration page is regrouped into five tabs. Connections held six cards, and four of them were about mirroring rather than connecting, so release, metadata and placement options were hard to find. Connections now holds the Sources card and the destination card at their own heights. A new **Mirroring** tab holds Repository Selection and Mirror Content on the left and Organization Structure on the right. Destructive Update Protection moved to the Automation tab next to the sync cards, and the Authentication tab is now called **Access**, since it also holds API keys. The import button moved from the page header into the Sources card as **Import repositories**: it imports from every source, so it no longer names one, and it is hidden when only Git URL sources are connected, since those have nothing to list. No setting changed
- GitHub App sources reuse GitHub's "not modified" answers (#563, thanks @cypherbits). Sources with a token already kept the ETag of each listing and asked again with it, which GitHub answers for free when nothing changed, but App sources fetched everything in full on every sync, so each scheduled sync spent the installation's rate limit on repository details, releases, milestones, issues and pull requests that had not changed. Sources without a token are unchanged, since GitHub counts those answers anyway
- Issue and pull request syncs make fewer GitHub requests that count against the rate limit (#555, thanks @cypherbits). The incremental listing carries the time of the last pass, so every sync asked for a new URL and never got GitHub's "not modified" answer, which is free. That time is now rounded down to the hour, so the pull request pass gets the free answer for the listing the issue pass just made, and syncs less than an hour apart share it too. A sync may look again at up to an hour of issues and pull requests that are already mirrored; they are updated in place, not copied again
- Issues that GitHub lists with no comments no longer get a separate request for their comments (#556, thanks @cypherbits). The listing already says how many there are, so this saves one request per such issue, most of all on a full pass
- The compose files and the Docker examples in the docs drop all Linux capabilities and set `no-new-privileges` (#544, thanks @zwimer). The app runs as a regular user and never had any of the capabilities Docker grants by default, so nothing changes day to day; it limits what someone who broke into the container could do. If you run the container as root, remove `cap_drop` or make sure the data directory belongs to root
- The Dashboard's Repositories and Recent Activity lists run down to the bottom of the screen instead of stopping at eight rows, so a tall screen shows more and a short one fewer, up to 50. They follow the window as it is resized. On narrow screens, where the two lists stack, they still show eight
- Pages keep what they last showed in this browser tab. Going back to the Dashboard, Repositories, Organizations, Storage or Activity Log shows that data at once and refreshes it in the background, instead of starting from a skeleton and waiting for the whole list again. Nothing is written to browser storage; a reload or a new tab starts fresh

### Fixed
- **Clearing the activity log during a sync synced repositories again** (#756, thanks @zwimer). **Clear activity history** deleted every job, the running ones too. A running Sync or Mirror then failed to record each repository it finished, logged `Mirror job with ID ... not found`, ran that repository twice more and logged it as failed, and a restart had nothing left to resume. Jobs still running now stay in the log until they finish, and a repository that finished is never run again because its progress could not be recorded.
- **GitLab projects without a container registry were reported as a token problem** (#755, thanks @zwimer). GitLab answers 403 when a project has its container registry turned off, and Gitea Mirror read every 403 as a token without `read_api`, so it warned that the token needed that scope. Since the answer counted as unknown, scheduled syncs also ran the container images step for those projects every time. Now only GitLab's `insufficient_scope` answer gets that warning, and a project whose registry is turned off, or open only to its members, counts as one without images.
- **Move left out mirrors whose source is gone** (#752, thanks @zwimer). While cleanup waited to act on a mirror whose source disappeared, **Move** left it out, and with the cleanup action `skip` or a dry run that wait never ends, so those mirrors stayed at the old place for good. They now move like the others, tagged **source gone** in the preview, and since they no longer sync, the move points the links in their copied comments at the new place itself. Cleanup acts on the recorded location, so it finds them there later.
- **New releases waited for a later sync, or the next full sync** (#746, thanks @zwimer). Gitea and Forgejo answer a sync request before they pull, and releases are read right after, so the release of a brand-new tag was skipped with a warning per tag until the next sync. Since v3.77.0 a scheduled sync only reads releases when they change, and a release skipped for its tag still counted as done, so it could wait for the next full sync, days later. Now a sync that asked Gitea to pull waits for it, up to a minute, when a release's tag is missing, and creates the release in the same sync. A tag still missing after that leaves the releases for the next scheduled sync, which asks Gitea to pull again. A scheduled sync that reads releases always asks for the pull too. The per-tag lines are debug now; the release summary line counts them.
- **A repository another run was working on was logged as synced** (#744, thanks @zwimer). When a scheduled sync reached a repository that a Sync, Mirror or other run already had in hand, it rightly left it alone, but then logged it as synced anyway. The same happened after a skipped mirror and in the logs of **Sync**, **Mirror** and **Retry**. Now only the line saying it was skipped shows, and **Sync Organization** counts a skipped first mirror as already in progress instead of mirrored.
- **Working out the next run of a cron schedule took seconds** (#740). It checked every minute until one matched, which took about 2 seconds for a weekly schedule and 14 for a monthly one, and held up the server each time a scheduled sync started and the Automation tab each time it showed the next sync. It now goes day by day, in under a millisecond, with the same results around clock changes.
- **Waiting out GitLab's rate limit** (#735, thanks @zwimer). gitlab.com allows 500 API requests a minute without a token, for the whole IP address. A GitLab source without a token asked for each issue's comments even after GitLab had refused the first, since only a token sees them, so a large tracker used up the minute after a few hundred issues and the sync stopped until its next run, a day later for some. The comments, labels and milestones are now asked for once. And when any GitLab, Gitea, Forgejo or Gitee source answers 429 with a reset within five minutes, requests to that host wait for it and the sync goes on. The log says so once an hour per host, and mentions that a token raises GitLab's limit.
- **A wiki warning for GitLab projects without a wiki** (#734, thanks @zwimer). GitLab keeps an empty wiki repository for every project with the wiki turned on, pages or not, and the check took it for a wiki the mirror was missing, so every sync warned and told you to recreate the mirror, which changed nothing. An empty source wiki now counts as no wiki.
- **Pull requests from deleted forks on Forgejo** (#727, thanks @zwimer). Forgejo answers a request for the changed files of a pull request whose head repository was deleted, as forks often are once merged, with a server error, and so did Gitea before 1.23.8. Each of those pull requests was written without its files, with a warning that logged Forgejo's error page, and read again on every sync. The files now come from the pull request's diff, which Forgejo still serves, and its commits, if they fail too, from a comparison of its merge base and head. A diff larger than 64 MB is noted as one the source cannot show and is not read again. An HTML error page from any source is now logged by its title instead of its markup.
- **`INCLUDE_ARCHIVED` had no effect** (#721, thanks @simonjohansson). The setting was stored but no import read it, so archived repositories were always imported, while every saved configuration said `false`. Imports now follow it, and so it keeps today's behavior, its default is now `true` and an upgrade sets it to `true` once. To leave archived repositories out, turn off **Archived repositories**, a new switch in Repository Selection on the Mirroring tab, or set `INCLUDE_ARCHIVED=false`. That covers GitHub, GitHub App, GitLab, Gitea / Forgejo and Gitee sources, organizations and starred repositories. Archived repositories already added stay and keep syncing, and repository cleanup still reads them, so a source that was archived is never taken for deleted. See [Environment variables](https://gitea-mirror.raylabs.io/docs/environment-variables/#repository-selection).
- **The Private repositories switch had no effect** (#722). Nothing read it, or `PRIVATE_REPOSITORIES` and `PUBLIC_REPOSITORIES`, so private and public repositories were always imported while the switch showed off for most people. It works now and is on by default, and an upgrade turns it on once, so nothing changes until you turn it off. If you had turned it off to leave private repositories out, turn it off again. Off leaves private and internal repositories out of imports, organizations and starred repositories; ones already added stay and keep syncing. In the environment it is the new `INCLUDE_PRIVATE`, and `INCLUDE_PUBLIC=false` leaves public repositories out. `PRIVATE_REPOSITORIES` and `PUBLIC_REPOSITORIES` stay ignored, with a line in the log when set to `false`: `docker-compose.yml` set `PRIVATE_REPOSITORIES=false`, so honoring it would stop private repositories for everyone with a copy of that file. See [Environment variables](https://gitea-mirror.raylabs.io/docs/environment-variables/#repository-selection).
- **Pull request dates read the same everywhere.** The Created and Merged dates in a mirrored pull request's issue are now written as 2026-12-09. They followed the server's locale, which in Docker wrote 12/9/2026, the 12th of September to most readers. Issues change as their pull requests are next updated.
- **A container image deleted on GitHub's side warned on every sync** (#707, thanks @zwimer). Some publishers clean up "untagged" versions on ghcr.io, which deletes the platform images a multi-platform tag points at, so the tag is still listed but `docker pull` fails for it. Gitea Mirror can't copy such an image either, and said so with a warning on every sync. Now the warning says what happened and comes once per image; later syncs log it at debug level. When the publisher pushes the tag again, it is a new image and gets copied.
- **Line comments of older pull requests kept failing on large repositories** (#703, thanks @zwimer). Pull requests mirrored before comments were copied got their comments on lines of code from one listing of every line comment in the repository, read once and shared. On a repository with thousands of them, such as jellyfin/jellyfin with about 17,000, GitHub took over 5 seconds a page and gave up partway through with a 502, and since a failed listing was not kept, every pull request asked for it again from the start and failed the same way. Each pull request now lists only its own line comments, and only when GitHub's GraphQL API, which reads most of them, could not.
- **Snapshots failed on a server with a private CA** (Docker). Certificates in `/app/certs` reached the app but not git, which the force-push snapshot and GitHub or GitLab destinations run, so a snapshot of a repository on such a server failed and blocked its sync. The entrypoint now also gives git the system CAs plus yours through `GIT_SSL_CAINFO`. Its check for a CA bundle mounted over the image's own also matched every container, so each one logged `System CA bundle mounted` and pointed `NODE_EXTRA_CA_CERTS` at the image's bundle; it now only does that when one is mounted.
- **Upload copies filled the log, in words few could read** (#695, #696, thanks @zwimer). A file GitHub took down for legal reasons answers 451, and a file that is broken on GitHub itself answers 416 to everyone, browsers included. Both counted as failures that might pass, so every sync downloaded them again and warned once per file, and the 416 warning showed only the storage server's own text, "The range specified is invalid for the current size of the resource". Now they are kept like a file GitHub no longer has, and not downloaded again until their text changes or the weekly full pass looks at every issue again. Each repository gets one line per sync that counts the files by reason in plain words, for example `2 files stay linked to GitHub: 1 taken down by GitHub for legal reasons, 1 broken on GitHub itself. LOG_LEVEL=debug lists each file`, and with `LOG_LEVEL=debug` every file gets its own line with its link, to open on GitHub. Failures that may pass, such as GitHub or the destination erroring or a stalled download, are still tried again next sync and make that line a warning. Attachments turned off on the destination, or a destination token that cannot read its account, are warned about once while the app runs instead of for every repository and sync.
- **Pull requests GitHub cannot diff warned on every sync** (#678, thanks @zwimer). For some pull requests GitHub cannot make the diff, for example when the repository no longer has their commits, and it answers "Sorry, there was a problem generating this diff" when asked for the changed files. The issue was written without them, said "the next sync tries again" at WARN, and was tried again on every sync, which never helped. GitHub's GraphQL API gives no files for such a pull request either, and that sent every pull request after it in the pass to the slower REST API. The issue now says "GitHub cannot show the changed files of this pull request" and counts as complete, so it is not tried again; issues already written this way are rewritten once on the next sync. A pull request that GraphQL cannot read no longer moves the rest of the pass to REST.
- **Two addresses were always trusted for sign-in** (#677, thanks @zwimer). Besides `BETTER_AUTH_URL`, `BETTER_AUTH_TRUSTED_ORIGINS`, the saved SSO providers and the address a request comes to, the app also trusted `http://localhost:4321` and `http://localhost:8080`, a leftover from testing SSO with Keycloak, whatever the settings said and with no way to remove them. Both are gone, and the startup line `Trusted origins (static)` lists only what the settings give. Nothing that worked before needs them: the address you open the app on is trusted when you use it, and an SSO provider's addresses since it was saved. Without `BETTER_AUTH_URL`, the auth address is now `http://localhost:` with the port from `PORT` instead of always 4321, and the Nix package's defaults follow `PORT` too.
- **A wiki added after the mirror was made never arrived, and nothing said so** (#684, thanks @Kunaren). Gitea and Forgejo copy a wiki only when they create a mirror, so a wiki started on the source later, or **Wiki** turned on later, stayed missing while every sync reported success. Their APIs offer no way to add it afterwards. With **Wiki** on, each sync now checks whether the mirror lacks a wiki the source has; when it does, the log warns on every sync and the Activity Log says so once, with how to copy it: delete the mirror on the destination, sync, and click **Retry**. The check asks the destination once per sync, and only when the mirror has no wiki looks at the source's wiki over git, which costs no API requests. See [A wiki is missing on the mirror](https://gitea-mirror.raylabs.io/docs/troubleshooting/#a-wiki-is-missing-on-the-mirror)
- **A `.env` copied from `.env.example` kept a placeholder as the sign-in secret.** The Docker entrypoint generates `BETTER_AUTH_SECRET` when it is empty or still the placeholder from `docker-compose.yml`, but `.env.example` had a different placeholder, so a copy of it kept that text as the secret. It now has the same placeholder, which the entrypoint replaces.
- **Container images failed with "Invalid URL" on Gitea that requires signing in** (#676, discussion #674, thanks @zwimer). Since 1.26, Gitea with `REQUIRE_SIGNIN_VIEW = true` offers a second way to sign in to its registry, `Basic realm="Gitea Container Registry"`, after the token address. The two arrive as one header, and the app took the last `realm` in it, the name "Gitea Container Registry", as the address to get a token from, so every image failed before anything was copied. The app now reads each offer on its own and uses the token address. A token address that is not a URL is now named in the error instead of a bare "Invalid URL"
- **The duplicate label cleanup said it merged nothing while moving issues** (#672, thanks @zwimer). When a copy had to stay because an issue could not be given the original label or the copy could not be deleted, the summary still came at INFO as "Merged 0 of 1 duplicate labels ...; 23 issues moved", and the reason was a separate warning. The summary now says what was removed, `Removed 1 duplicate label on <repository> (type/feature)`, and a copy that stays gets one warning with the label, how many issues could not be moved and Gitea's answer for the first of them. An issue that cannot be moved now keeps only the copy it carries; the other copies of that name are removed
- **Labels created again on every sync** (#670, thanks @zwimer). Newer Gitea, like 1.27, lists only the first 30 labels of a repository unless asked page by page, and the issue and pull request passes asked once. In a repository with more labels, the ones past those 30, such as `pull-request` and `question`, looked missing and were created again, `pull-request` on nearly every sync. Issues mirrored at the same time could also create the same new label twice, on any version. Labels are now read page by page and each one is created once. The next sync merges labels that share a name into the oldest one: issues carrying a copy get that label, then the copies are deleted. It reads every issue of the mirror once to find them, only while copies exist, and asks GitHub for nothing. Labels created for mirrored issues also get their GitHub color now instead of gray
- **A rate limit stop counted as a failure outside scheduled runs** (#660, thanks @zwimer). When GitHub's hourly budget ran out during a job that resumed after a restart, the log showed the stop twice at `ERROR` with stack traces, the job was marked failed, and the repository it was on stayed failed until the next sync. **Mirror** and **Sync** from the Repositories page also marked the job and the repository failed. Scheduled runs already handled it. Now every path does the same: one `WARN` line, the repository goes back to the status it had, and the job and the repository's Activity Log entry are a warning instead of a failure, so no "Mirror Failed" notification is sent for it. A rate limit during **Approve** puts the repository back to waiting for approval. A job that resumes after a restart and fails for another reason is now logged once instead of two or three times
- **Every start sent refused requests to Gitea for each repository not yet mirrored.** Before the server started, the Docker entrypoint and the Nix service ran a repair pass that looked up every imported or failed repository in Gitea, to mark ones that already existed as mirrored. Since tokens were encrypted at rest (July 2025) it sent the encrypted token, so every lookup was refused and the pass never repaired anything; an account with 267 imported repositories got 385 refused requests and 8 warnings on each start. The pass is gone instead of fixed: mirroring a repository already checks whether it exists on the destination, and unlike the pass it also checks that the mirror there is of the same source and leaves repositories that are not mirrors alone. `GITEA_REPAIR_REQUEST_TIMEOUT_MS` and `GITEA_REPAIR_PROGRESS_INTERVAL` no longer do anything
- **Password managers filled the token fields with the app's login** (#645, thanks @eliasfloreteng). Saved tokens are no longer sent back to the page, so the token fields on the Configuration page load empty, and next to a username field they looked like a login form. Browsers filled in the gitea-mirror email and password there, and since the page saves every change, the email became the source or destination username and the password its token, so every request to it failed with 401. The token, secret and username fields on the Configuration page now tell browsers and password managers to leave them alone.
- **Mirrored pull requests lost their details on a later sync** (#628, thanks @zwimer). When GitHub answered with an error for a pull request's details, commits or changed files, the sync wrote a short version of the issue instead, and it did that even when the copy on Gitea or Forgejo already had the full one. The author, branches, commits and file list were replaced, and `[MERGED]` or `[CLOSED]` dropped out of the title. A copy that has the full version now keeps its description, and only its title, state and milestone are brought up to date. A pull request with no copy yet still gets the short version, and its title now carries `[MERGED]` or `[CLOSED]` like the full one.
- **Notification cards of different heights.** On the Notifications tab, the Notifications card ended a little above the Notification Events card beside it, and their footer lines sat at different heights. The two cards are now the same height and their footers line up.
- **A gap on the Automation tab.** Since the Configuration page was split into five tabs, Destructive Update Protection sat beside Automatic Syncing and Database Maintenance stacked on top of each other, and left an empty space under it about half a card tall. Automatic Syncing and Database Maintenance are side by side again at the same height, and Destructive Update Protection now runs across the full width like Repository Cleanup, with its four choices in one row on wide screens and the snapshot directory taking the room the two number fields do not need. When only one of the two top cards is switched on, each gets its own row instead of the switched off card being stretched into an empty box, and the pair stacks below 1024 px wide. The last and next run lines in their footers broke into pieces where the card was narrow, at 1440 px wide among others; they now stack, in both cards at once so the footers line up. The protection card's footer now describes the selected mode; it said "Applies to Always Backup and Smart modes" under every mode, although approving a held sync in Block & Approve takes a snapshot too. With Database Maintenance off, its footer no longer says old activity logs are removed automatically
- **Pull requests turned off on a GitHub repository showed up as an error on every sync** (#621, thanks @zwimer). GitHub answers the pull request list of such a repository with `Not Found` instead of an empty list, so the step failed, started over on the next sync and logged `Failed to mirror pull requests` again. On that answer the sync now asks GitHub whether the repository has pull requests turned off, and if it does, it skips them with a debug line. Any other `Not Found` is still an error. A repository with nothing to mirror, such as no issues, no pull requests or pull requests turned off, also stopped running a full pass and logging `No mirrored ... found in Gitea` on every sync: the destination being empty is expected there, so it is no longer taken for one that was recreated.
- **Scheduled syncs that a restart interrupted waited for the next scheduled run** (#620, thanks @zwimer). Jobs started from the UI already resumed after a restart, but scheduled runs recorded no job, so their repositories stayed `failed` until the schedule came round again. Scheduled runs now record a job, and a restart resumes the repositories they had not reached, with the same limit of 3 resumes without progress. Repositories waiting for their job say so instead of asking for a retry, and resuming after a restart is logged at `INFO`: it no longer logs `ERROR ... Middleware recovery timeout` when it outlasts the first request, or a warning that the previous run left jobs unfinished.
- **A restart skipped the scheduled run that was due and pushed the next one a whole period out.** Every start set the next run to the schedule's period from then, so a run that came due while the app was down never happened, and with restarts more often than the period, scheduled syncs never ran. The next run is kept now, and an overdue one starts right after the app comes back.
- **Reading the database from outside the app made its writes fail.** While another program read `gitea-mirror.db`, such as the `sqlite3 ... ".backup ..."` command on the backups page or `bun run db:studio`, any write by the app failed at once with `database is locked`, and a mirror job or event failed with it. The app now waits up to five seconds for the other program to finish
- **Custom CA certificates could stop the container from starting.** The entrypoint wrote its bundle into `/app/certs` and then read every `*.crt` there, the new bundle included. When a certificate's name sorted before `ca-bundle.crt`, such as `a-root.crt` or any name starting with a capital letter, the bundle was copied onto itself and the container exited on every start with `input file is output file`. A read-only `/app/certs` stopped it too. The bundle is now built in the temporary folder, so `/app/certs` can be read-only (a Kubernetes ConfigMap, say), and a `ca-bundle.crt` left there by older versions is skipped
- **A data folder owned by another user started a broken app.** When the container could not read its saved secrets, it started with empty ones and a read-only database, and the health check still passed. It now stops with a message that names the uid and the `chown` that fixes it
- **The MCP tools failed with `HOST=::` when IPv6 was turned off** in the container (#605, thanks @zwimer). They called the app at `[::1]`, which does not exist then, although the app still answered on 127.0.0.1. Every wildcard `HOST` now uses 127.0.0.1, which a container keeps even on a network with no IPv4
- **Dropdowns inside the mobile filter panels could not be used.** On a phone, the status, owner, organization and destination filters on the Repositories page and the name filter in the Activity Log opened their list, but a tap went through it to the panel behind. The panel came from a library that brought its own older copy of the code that layers popups, so the two did not know about each other. Both now use the same copy
- **Unchanged and missing GitHub answers were logged as errors** (#606, #608, thanks @zwimer). gitea-mirror asks GitHub whether anything changed, and "nothing changed" (304) was written as an `ERROR` line, so a quiet sync of four repositories added over 20 of them and a metadata re-run hundreds. The per request lines are `DEBUG` now, whatever the answer; the code that made the request, or the rate limit handling, says what a failure means
- **A deleted source repository was asked for its releases, milestones, issues, pull requests and advisories on every sync** (#608, thanks @zwimer). When GitHub answers 404 for the repository itself, the sync now skips the rest of its metadata and logs one line: a warning the first time, information once repository cleanup has recorded the source as missing
- **The concurrency warning repeated for every repository** (#607, thanks @zwimer). It now says once, at `INFO`, that issues or pull requests are created several at a time and may be numbered out of order in Gitea, and how to keep the source order, and again only when the setting changes
- **A rate limit filled the log** (#612, thanks @zwimer). Its line named the route, as in `GET /repos/{owner}/{repo}/pulls/{pull_number}/files`, and is now the path that was asked for. One rate limit on a repository with four pull requests also wrote about 45 lines, 30 of them `ERROR`: the warning once per request in flight, a second error line per request, and a seven line error block per item. It is now one warning, plus the lines saying which sync stopped. A rate limit is no longer counted as a failed item, and an item that keeps failing gets one `ERROR` line instead of two blocks with a stack trace
- **Old jobs showed as in progress in the Activity Log forever** (#610, thanks @zwimer). Before v3.57.0 a shutdown marked a running job as stopped without finishing it, and recovery only resumes jobs still marked as running, so such a job stayed "Mirroring in progress". Startup now closes them as failed with "Interrupted by a restart and never resumed". A job stopped by a shutdown right as it started is now left for recovery as well, and only a running job spins in the Activity Log; a per repository "started" event reads "Mirroring started" or "Sync started"
- **`HOST=*` and IPv6** (#605, thanks @zwimer). The docs now say that `::`, or `*`, listens on IPv6 and IPv4 both, where `0.0.0.0` is IPv4 only. With `*`, the MCP tools called the app at `http://*:4321`, which works only because Bun accepts that address; they now use `127.0.0.1`, as with `0.0.0.0`
- A manual sync logs one line per repository instead of two when nothing changed, and the trusted origins at startup are on one line
- **Repository cleanup never checked repositories that came in through your stars while Starred repositories was off** (#600, thanks @zwimer). Such a repository stays marked as starred after an unstar, and with the option off cleanup skipped every one of them, so a deleted source behind one was never found. Cleanup now reads your stars for them and looks up any that are no longer starred: a deleted source counts as gone, an unstar alone does not. With **Starred repositories** on, an unstar still counts as gone
- **Release files added as a link were downloaded again on every sync** (#596, thanks @zwimer). Forgejo lists such a file with a size of 0, so it never matched the copy on the destination: each sync deleted that copy, downloaded the file and uploaded it again, and a failed download left the release without it until a later sync. When the source gives no size, a file with the same name already on the release now counts as mirrored. The log says "size not given by the source" instead of "0 bytes"
- **All releases / Keep latest snapped back to 10 when cleared** (#595, thanks @zwimer), while the note under the release table said empty means no limit. That box always needs a number: it can now be cleared while typing, a whole number of 1 or more is saved, and leaving it empty puts the saved value back. The note says only the other boxes can stay empty, and the empty **Pre-releases** / **Keep latest** box reads "all" like the others
- **Repository cleanup never checked a public only source** (#589, thanks @zwimer). For a source with no token it asked for the account's own repositories, which on Gitea and Forgejo went to `/users//orgs` when the username was empty too. The request failed on every run, the log said the account might be deleted or banned, and the source was skipped, so a repository deleted there was never noticed. Cleanup now lists the organizations added to such a source and looks up its other repositories one at a time; starred repositories on it are left alone. Gitea and GitLab sources also refuse to build a listing address for an empty username
- **A mirror run deleted a regular repository that had the name it needed**, then created the mirror in its place. It now leaves that repository alone and fails with a message saying to rename or delete it on the destination, or to give the repository another destination. A failed import looks the same and is deleted by hand from its page on the destination, as before
- **Repository cleanup could archive or delete a repository that was not the orphan's mirror**, with **Apply to the destination too** on. A row with no recorded location was acted on wherever the mirror strategy would put it, whatever sat there: a regular repository, another source's mirror of the same name, or, through the redirect Gitea leaves at the old address of a renamed repository, wherever that repository went. Cleanup now only acts on a repository it has confirmed mirrors that source, at its current address, and deletes never follow a redirect. Run now, the cleanup event and the notification name what was left alone
- **Creating an OAuth application with a refused redirect URL failed with a 500** that hid the reason. `POST /api/sso/applications` now answers 400 with what is wrong and what to use instead (web applications need https on a real host name; `type: "native"` allows http on localhost). Changing redirect URLs with `PUT` follows the same rules per application type, which it did not before; a URL the application already has can stay
- Repository cleanup during a scheduled sync ignored **Protected repositories** and sent no cleanup notification, because it ran its own loop over the orphaned repositories. It now runs the same cleanup as the 6 hour check and Run now (#549)
- `PUT /api/sso/applications` can change an OAuth application. Every change was refused, because the request did not match what the auth library expects, and `disabled` could not be set at all. Dynamic client registration at `/api/auth/oauth2/register` works for the owner too: an old route of the app's answered that address and failed every request
- The Repository Cleanup card now has the **Apply to the destination too** switch (#558, thanks @zwimer). It was only available as `CLEANUP_DELETE_FROM_GITEA`, so with the card set to archive or delete, cleanup only changed gitea-mirror's own list and left the destination alone without saying so. The action tiles now say which of the two happens, and the Database Maintenance card says it never touches repositories.
- A job that keeps taking the app down is no longer resumed on every restart (#564, thanks @nyrixx). After a crash, a job was only resumed once its last checkpoint was 10 minutes old, although nothing else could still be running it, so the app went down again about 10 minutes after each start, with no end. Jobs left by the previous run are now resumed as soon as the server starts, and a job resumed 3 times in a row without finishing a repository is marked failed with a message saying so. The startup step in Docker and Nix no longer resumes jobs itself: it stopped after 30 seconds with the job half done. A clean stop also left its jobs unfinished for good, despite saying they would resume on restart; they now resume too
- Hitting GitHub's rate limit during a mirror, sync or retry started from the UI no longer shuts the app down (#557, thanks @zwimer and @nyrixx). The batch stopped as it should, but the error it ended with had nothing to catch it, so the server treated it as a crash and exited. Scheduled syncs were not affected. Repositories the batch did not reach keep their status.
- Database maintenance's next run follows the retention period (#548, thanks @zwimer). Changing the retention period kept the next run where the old period had put it, so going from 3 months to 1 day still waited up to a week while the card said it runs every 6 hours. Shortening the period now brings the next run forward, and lengthening it never pushes back a run that is due. Repository cleanup also wrote its own time into the same field, moving the next maintenance run to a day later whenever it found a repository whose source was gone; it no longer touches it. The Repository Cleanup card now says it checks every 6 hours and with each scheduled sync, where it only mentioned the sync
- Release asset uploads no longer fill the disk (#539). When the destination answered before reading the whole upload, such as a reverse proxy refusing a large asset with 413, the temporary file stayed open after it was removed, so its space was only freed by a restart, and every sync retrying the asset leaked another one. The file is now always closed before it is removed
- Mirrors follow a Gitea or Forgejo server that moved to a new address (#535, #536). Every repository recorded on the old address failed with "mirrored to ... but the configured destination is ...", because nothing updated the recorded address. A repository is now repointed when the configured server already has a pull mirror of the same source, at the repository's recorded or expected location, that the token can push to. Push targets are never repointed
- `/api/health` caches a failed check for the latest release for 15 minutes and keeps the last version it knew (#533, #534). Only a successful check was cached, so after one failure every health check (every 30 seconds in Docker) asked GitHub again and kept the anonymous rate limit used up
- `AUTO_IMPORT_REPOS=false` (auto import off) now also holds for the run right after startup (#532). With scheduling on, that first run imported every repository from the sources on each restart; only the scheduled runs after it checked the switch
- **Discover** on the SSO provider form no longer puts the provider's hostname (such as `accounts.google.com`) into the Domain field. Domain is your users' email domain, and since SSO only creates accounts and links existing ones for emails in that domain, the hostname refused everyone. The form and the provider list now warn when Domain is the provider's hostname, so providers saved that way can be fixed
- Settings saved on the Configuration page no longer turn back off at every restart when a GitHub or Gitea credential is set through environment variables. In that setup the environment is read again on each start, and a true/false variable that was not set counted as false and was saved over the stored value. That switched off topics, issue and other metadata mirroring, private repositories, the schedule, skipping recently mirrored repositories and more, reset the mirror strategy, and turned import of new repositories back on after it was switched off. A variable that is not set now keeps the stored value; one that is set still wins. `true` is accepted in any case. An interval variable (`GITEA_MIRROR_INTERVAL`, `SCHEDULE_INTERVAL`, `DELAY`) still switches the schedule on, as before
- Organizations pinned to a GitHub App source were labeled **Public only**. An App source has no token, and the label only checked for that
- Mirroring release assets could take all of a machine's memory and push it into swap (#523). Each asset was held in memory while it was copied from the source to the destination, and copied again on the way, so one asset took up to about three times its size, and the memory was not given back between assets: a 300 MB asset took about 1 GB. Assets now pass through a file in the data directory (`data/tmp/release-assets`, next to the database), so a sync holds only a small piece of an asset at a time, whatever its size: in testing, a 1 GB asset peaked at about 160 MB instead of 1.3 GB. The file is removed after each upload, and anything left behind by a crash is cleared after a day. The data directory needs room for the largest asset while it is copied. Uploads to the destination now use chunked transfer encoding instead of a Content-Length header
- A large repository whose first mirror took longer than five minutes failed with `Network error: The operation timed out.`, and Retry then failed with "not a mirror" and `HTTP 400: Bad Request` (#521, #502). gitea-mirror stops waiting for a request after five minutes, but Gitea and Forgejo carry on with the import, and until it ends the repository has no mirror settings, so a sync request is refused. When the migrate call gets no answer, from that timeout or from a proxy, gitea-mirror now looks at the destination and follows the import if one is running. Retry, Sync and scheduled syncs wait for a running import too, up to 30 minutes, instead of failing at once. An import that fails is left on the destination looking exactly like one still running, so the message after the wait, and the "not a mirror" error, now say to delete the repository there and retry
- A mirror the destination refuses to create says why (#511). Gitea and Forgejo reject the request with a plain sentence, such as "You can not import from disallowed hosts." for a source on a private address when `ALLOW_LOCALNETWORKS` is off, but the error only read "HTTP 422: Unprocessable Entity". The sentence is now added to the error, cut to one short line. Other requests still show the status only
- The Dashboard's repository list links to the destination for repositories that are mirroring, syncing or archived, like the Repositories page does, and its status labels are capitalized the same way (#512)
- Importing from a slow self-hosted GitLab failed with `TimeoutError: The operation timed out.` (#506). Projects were listed 100 to a page, and a busy instance took longer than the 30 second source request timeout to build a page of full project objects, even when cached. Listings ask for 100 a page and, when a page times out, carry on from the same place at 50, then 20, then 10 a page, keeping the smaller size for the rest of that listing. v3.51.6 fixed this with 20 a page for everyone, which made the listing about twice as slow on a fast instance (300 projects from gitlab.com: 11 s at 100 a page, 20 s at 20), so only an instance that times out pays for smaller pages now. The listing still stops at 50,000 projects
- A `DATABASE_URL` that is not SQLite, such as a `postgresql://` URL, opened a new, empty database (#502). Until v3.25.0 the variable was not read and the database always lived in `data/gitea-mirror.db`; since then such a URL was read as a file path, so a setup with one started over after upgrading, in a file outside the data volume that a recreated container lost again. The push engine put its clones next to that file too. Any scheme other than `sqlite://` and `file:` is now ignored with a warning, without the URL's password, and the default location is used, which is where those setups kept their data before v3.25.0
- `PRE_SYNC_BACKUP_STRATEGY`, `PRE_SYNC_BACKUP_ENABLED`, `PRE_SYNC_BACKUP_KEEP_COUNT` and `PRE_SYNC_BACKUP_RETENTION_DAYS` had no effect (#503). A new configuration, whether made by the environment loader or on first sign in, stored the built-in backup settings, and a stored setting wins over the environment. They now set the starting values, and so does `PRE_SYNC_BACKUP_DIR`, which a first sign in also overrode. Configurations that already exist keep their settings. The environment loader also no longer turns an old `backupBeforeSync: false` into Smart on restart
- Release asset downloads give up after two minutes without data. A hung connection used to hold the sync for good, since downloads had no timeout at all; such an asset now fails and the next sync tries again
- A repository whose first mirror hit a gateway timeout stayed green without its releases, issues or anything else a first mirror brings (#496). The migrate call stays open for the whole clone, so a reverse proxy can give up on it while Gitea carries on, and the retry then found the repository in place and only recorded that it exists. With scheduling off nothing ever came back for the rest. Finding an existing mirror now runs a full sync, after waiting up to 30 minutes for an import Gitea is still running
- Release assets of private GitHub repositories failed with `404 Not Found` on every sync while their releases, issues and pull requests mirrored fine, because `browser_download_url` only accepts a browser session on a private repository. They now download through GitHub's REST asset URL. Each of those downloads spends one API request and stops when the rate limit gate closes; public repositories keep the browser URL, which spends none (#497)
- Organization cards cut off the buttons on their bottom row when the grid's columns came out narrower than that row, as on a 4K screen with five columns. Columns are now at least 30rem wide instead of 27rem, which fits the row, and a longer label such as Forgejo moves the link buttons onto a second line instead of past the card's edge
- The Activity Log came back as an error instead of the feed once a sync had finished with a warning. A run whose release filter matched nothing on the destination leaves a job whose status is `warning`, and the feed validated the status with the repository status list, which has no such value
- Long lists no longer put every row in the page. The Repositories page built a card for every repository even on desktop, where the cards are hidden, and the Storage table rendered every row; with 3,000 repositories the Repositories page held over 120,000 elements. Only the layout on screen is rendered now, and the mobile cards and Storage rows are virtualized like the desktop table, so a few hundred elements are on the page whatever the count
- The owner and organization filters on the Repositories page and the name filter on the Activity Log list names in alphabetical order regardless of case (#487). A plain sort put every capitalized name before the lowercase ones and accented names last
- Scrolling the Repositories table on desktop dropped frames on slower machines. Each scroll step rendered the filters and every visible row again, and each row coming into view forced a style recalculation for its name. Only the rows coming into view render now; with the CPU slowed 4x, a scroll frame went from about 31 ms to about 13 ms
- Destination release listings stopped after 30 releases. Gitea and Forgejo ignore `per_page` and answer 30 a page, and the listing stopped on any page shorter than the 100 it asked for. The release limit only trimmed within the newest 30 on each sync, the Storage page counted at most 30 releases per repository, and the release filter preview showed only the newest 30 tags. Listings now page with `limit` until the total the destination reports
- The sync button on an archived repository says **Sync** like every other row instead of **Manual Sync**, so the wider label no longer pushes the row's status badge out of line. Hovering it explains that automatic syncs are off for archived mirrors
- The Activity Log summary no longer shows a repository as syncing after a quick sync finished (#454). Events are stored to the second, and a sync that starts and finishes in the same second could come back in the wrong order, so the start event was counted as the current state. Activities now come back newest first within the same second too, and the summary counts a finish over a start from the same second
- Issue and pull request passes over large repositories finish across rate limit resets (#449 follow-up)
  - A pass stopped by the rate limit keeps the numbers it finished, and the next run repeats the same pass and skips them unless they changed since it started; before, every run started over from the first item, so a repository too large for one hour of budget never completed a pass
  - The weekly full pass no longer fetches comments for issues, or the detail, commits and files of pull requests, that are already in the destination and have not changed since the last completed pass; it lists everything and corrects title, body, state and labels from the listing
  - A sync paused by the rate limit logs one line instead of the error object with every partial result, and its activity entry says it was paused
- No request leaves the process while GitHub is rate limited (#437, second report)
  - The v3.37.0 change stopped the scheduler run from holding its lock through a rate limit, but every other request already queued in the run still went to GitHub and came back 403, and the retry helper sent each of them three more times; GitHub counts requests made while limited toward abuse detection and one account was suspended that way
  - Every GitHub client now holds its requests while the source is paused: a limit that resets within two minutes is waited out inside the request, a longer one fails the request at once without contacting GitHub, and the rate limit probe endpoint stays available so the pause can end early
  - The retry helper no longer retries a rate limit refusal and stops starting the remaining items of the batch
  - A rate limit refusal inside the issues, pull requests, releases, labels or milestones pass now fails the repository (which the scheduler already puts back to its previous status and retries after the reset) instead of moving on to the next component, and a pull request whose detail call was refused is no longer written as a stripped down issue
  - A secondary rate limit pauses the whole client for its retry-after window, not only the request that was told to slow down

### Security
- Raised Astro to 7.4.7 and the node adapter to 11.1.13 in the application (GHSA-r3h5-4585-7x3w, the image endpoint could read files from a folder whose name differs from the build output folder only in letter case, on case sensitive filesystems; GHSA-mh32-jxcr-mh9f, attribute injection in dynamic tag names). The documentation site got the same Astro bump in #516. Astro 7.4 needs vite 8.3 and devalue 6, so those overrides moved to `^8.3.5` and `^6.0.3`, both above the earlier security floors
- Source URLs go through the outbound guard too (GHSA-p7w3-46pg-mv6h): `POST /api/sources`, `PUT /api/sources/:id` and the configuration save refuse link local and metadata addresses for source and destination URLs, the source fetch helper pins and never follows redirects like the other user supplied URLs, source errors no longer carry the upstream body in their message, and errors raised by a request to another host are never forwarded to API clients whatever words they contain
- Fixed four privately reported vulnerabilities (GHSA-9m33-xfrc-5jxw, GHSA-6m23-28hh-gjh2, GHSA-2hpx-83vg-gm45, GHSA-5pp8-r7f5-6q8p)
  - `POST /api/gitea/test-connection` and `POST /api/github/test-connection` now require a signed-in user; they were the only non-public API routes without a guard and made a server side request to any URL in the body
  - The email sign-up endpoint is closed server side once an account exists (`AUTH_ALLOW_SIGNUP=true` reopens it); only the signup page redirected before, so anyone reaching the instance could create an account through the API
  - SSO providers are scoped to the user who created them for listing, updating and deleting, and the OIDC client secret is no longer returned by the API (the form keeps the stored secret when the field is left blank)
  - HTTP errors from Gitea and other hosts no longer carry the upstream response body in the message, so an error can no longer echo the content of a host the caller chose
  - Requests to user supplied URLs (connection tests, OIDC discovery, ntfy, Gotify, Apprise and webhook notifications) refuse link local and cloud metadata addresses and no longer follow redirects; private networks stay allowed because mirroring to a LAN Gitea is the normal deployment
- Raised the zod floor to 4.6.7 in the application (GHSA-mrhx-c7xc-m3w5, memory exhaustion while validating an oversized array that has a length limit). Before 4.6.6 zod still checked every element of a list longer than its `.max()`; the MCP tools' repository id list is the one capped array that takes outside input, behind an API key. Astro's own nested zod 4.5.4 now resolves to the same 4.6.7
- Raised the devalue floor to 5.9.2 in the application and the documentation site (GHSA-9rgm-9g3h-6x36, denial of service through malformed input); both lockfiles resolve 5.9.4
- Raised the dependency floors for the advisories published on 2026-09-08: Astro 7.2.8 (remote code execution through AVIF image optimization, and an authorization bypass when stripping the configured base), @xmldom/xmldom 0.8.15 (eight parser and serializer issues), sharp 0.35.4 (libheif), svgo 4.1.0 (removeScripts sanitization) and js-yaml 4.3.2 (merge-key CPU use). Applied to both the application and the documentation site.

### Added
- A Storage page that shows how much space the mirrors take on the destination (#479)
  - Cards for the total, Git + LFS, release assets and how many mirrors are measured, bars by destination owner and for the largest repositories, and a sortable table with search and an owner filter
  - Sizes come from responses a sync already fetches: the destination repository lookup before `mirror-sync` (Git plus LFS) and the release listing the retention pass reads (release assets). No extra requests to the source or the destination
  - A repository whose release assets are most of its size gets a hint that a lower release limit removes the oldest releases
  - The same numbers are available from `GET /api/storage`
- Read only API keys
  - **Create key** in the **API Keys** card has an **Access** choice, and read only keys show a badge in the list
  - A read only key can call every `GET` endpoint; any `POST`, `PUT`, `PATCH` or `DELETE`, and every `/api/auth/*` call except `get-session`, gets `403` with the code `API_KEY_READ_ONLY`
  - Existing keys keep full access
- An MCP endpoint at `/api/mcp` for Claude, Cursor and other MCP clients
  - Takes an API key in `x-api-key`; clients that send headers to a remote server (Claude Code) connect to it directly
  - Eight tools: `list_repositories`, `get_repository`, `list_failures`, `list_organizations`, `add_repository`, `add_organization`, `sync_repositories` and `retry_repositories`. None of them delete, archive or change settings
  - The tools act through the REST API with the caller's key, so a read only key can look but every change is refused. `MCP_INTERNAL_URL` sets the address they use when the app is not reachable on its own `HOST` and `PORT`
  - `gitea-mirror-mcp` in `mcp/` is a stdio bridge for clients that start a local command (Claude Desktop, Cursor). It has no dependencies and is published to npm from `mcp-v*` tags; setup is in `mcp/README.md` and on the documentation site
- Choose which releases count as candidates: every one, or stable releases only
  - A **Pre-releases** switch sits under the two release numbers in the mirror settings, and the same choice is in the per organization and per repository **Mirror options** dialog, where **Inherit** means the global value
  - The release controls in the global mirror settings are listed under each other instead of beside the switch, and in the **Mirror options** dialog the release limit, asset limit and tag rules sit directly under the **Releases** row instead of on a separate tab
  - **Stable only** skips everything the source marks as a pre-release, and the default **All releases** keeps the previous behaviour
  - The filter runs before the release limit and looks further back first, so "the newest 10" means the newest 10 matching releases rather than whatever survives of the newest 10
  - The retention pass also removes destination releases the filter excludes; a release the destination reports no pre-release flag for is kept, so an unknown flag never deletes the wrong thing
  - `RELEASE_TYPE=all|stable` seeds the global default, and no migration is needed because the value lives inside the existing JSON columns
- Filter mirrored releases by tag name with **Include tags** and **Exclude tags**
  - **Custom tag rules...** opens a dialog holding the two lists, both in the mirror settings and in the per organization and per repository **Mirror options** dialog, where leaving both empty means the level above
	- A pattern is a glob over the whole tag (`v*`, `v1.*`, `*-rc.*`, `?` for one character) or a regular expression in slashes (`/^v\d+\.\d+\.\d+$/`), matched case-insensitively; exclude wins when both lists name the same tag, and a pattern that cannot compile is ignored instead of failing the run. Commas inside the slashes belong to the expression (`/^v\d{1,3}\.\d+$/`), in the dialog and in the environment variables alike
  - This is the filter for projects that ship release candidates without marking them as pre-releases, which the type filter cannot separate
  - A tag filter widens the release scan like the type filter does, so the limit counts the releases that match, and the retention pass removes destination releases whose tag no longer matches, including ones the destination reports no pre-release flag for
  - When the filters delete every release the destination had, the activity log shows a highlighted **warning** entry "All releases removed" and the **Sync errors** switch sends the same alert, so an over-broad rule cannot empty the destination silently
	- The dialog lists the releases the destination already holds and crosses out the ones the draft rules would delete on the next sync, so a pattern can be checked before saving. Opened from a repository it previews that one; from an organization or the global settings it adds a picker over the repositories the rules cover
  - `RELEASE_INCLUDE_TAGS` and `RELEASE_EXCLUDE_TAGS` seed the global lists; the values live in the existing JSON columns, so no migration is needed
- Notifications for newly discovered repositories
  - "New repositories discovered" on the Notifications page, with three sub-switches under it: new repositories in your own account, in one of your organizations, and starred repositories
  - The scheduled sync, the boot auto-start and Sync Organization send them once per group with the repositories that were imported; all stars share a single "Starred" alert because their owners are arbitrary, and a long list is cut to the first 10 names plus an "and N more" line
  - The stored configuration gains `notifyOnNewOwnRepo`, `notifyOnNewOrgRepo` and `notifyOnNewStarredRepo` (default on) below the existing `notifyOnNewRepo` master switch; no migration is needed because they live inside the existing JSON column, and a row saved before them behaves as all three on
- List view for the Organizations page (#428)
  - A cards/list switch in the toolbar; the list shows one row per organization with its role, destination, repository counts, last mirrored time, status, the same actions as the cards and the source and destination links, so a few dozen organizations fit on one screen
  - The choice is remembered per browser, next to the theme and time format preferences
- Incremental issue and pull request sync (#449)
  - After a complete pass, the issues and pull request passes ask GitHub only for items updated since the last one (with a 10 minute margin), so comments, pull request details, commits and files are fetched only for what changed instead of for every item on every sync
  - The watermark is stored per repository in the metadata state and only moves when a pass finishes with no failed item
  - A full pass still runs when the last one is older than 7 days, when the destination has no mirrored issues or pull requests, and after Reset metadata
- Releases mirror from Gitea and Forgejo sources, Codeberg included (#440)
  - The release mirror lists releases through the repository's own source instead of always through the GitHub API, and keeps the same release limit, asset limit, per-destination lock, tag check and retention pruning
  - Release assets are downloaded with the credentials of the host they live on, so a Gitea source uses its own token and a public one needs none
  - The release switch and its two limits are enabled for Gitea and Forgejo sources; GitLab stays code only
- Sync an organization that is already mirrored (#429)
  - The organization card menu gains Sync Organization for mirrored and failed organizations; the Mirror button only ever covered the first run
  - `POST /api/job/sync-org` re-discovers the organization's repositories from its source, mirrors the imported ones and syncs the mirrored, synced and failed ones, leaving rows another run owns alone; the organization is claimed before the response so two clicks cannot both start a run
- CSV export of repositories and organizations (#428)
  - `GET /api/repositories/export` and `GET /api/organizations/export` return the tables without the internal fields (ids, sync metadata, mirror option overrides); an Export CSV button sits in both toolbars and API keys work on both routes
- The login page can open on SSO (#438)
  - `AUTH_DEFAULT_METHOD=sso` sets the instance default, and each browser remembers the method it last signed in with; the new public `GET /api/auth/methods` tells the login page which methods exist and which to open on
- Public organizations without a source connection (#409)
  - The Add Organization dialog offers a Public only mode, the default when no source is connected: pick GitHub, GitLab or Gitea/Forgejo, optionally an instance URL, and the organization is imported anonymously
  - A tokenless source row is found or created for that provider and host and the organization is pinned to it, so attribution, locks, the scheduler and cleanup keep working per source
  - Anonymous GitHub clients keep the throttling and rate-limit backoff of authenticated ones, and the scheduler, per-repo mirror, retry, sync and recovery paths gate on the destination token instead of a source token
  - Sources with no username and no token are saved and shown as Public only, and the organizations and repositories pages work with no configured source
- Per-organization source selection for multi-source accounts
  - Organizations remember which source they import and mirror from; migration 0020 backfills the pin from each organization's repositories when they agree on one
  - Source picker in the add-organization dialog and on organization cards when more than one source is connected
  - `POST /api/sync/organization` persists `sourceId`, and `PATCH /api/organizations/:id` sets or clears it
  - The bulk import only clears a pin it created itself in the same run when a second source lists the same organization; pins set through the picker or the add dialog are kept
- Multi-source support: connect multiple source services per user (#375 follow-up)
  - Sources list on the Configuration page with add, edit and remove per source
  - Per-repository source attribution, with credentials resolved from each repository's own source
  - Per-source locking, discovery, auto import and cleanup
- Git LFS (Large File Storage) support for mirroring (#74)
  - New UI checkbox "Mirror LFS" in Mirror Options
  - Automatic LFS object transfer when enabled
  - Documentation for Gitea server LFS requirements
- Repository "ignored" status to skip specific repos from mirroring (#75)
  - Repositories can be marked as ignored to exclude from all operations
  - Scheduler automatically skips ignored repositories
- Enhanced error handling for all metadata mirroring operations
  - Individual try-catch blocks for issues, PRs, labels, milestones
  - Operations continue even if individual components fail
- Support for BETTER_AUTH_TRUSTED_ORIGINS environment variable (#63)
  - Enables access via multiple URLs (local IP + domain)
  - Comma-separated trusted origins configuration
  - Proper documentation for multi-URL access patterns
- Comprehensive fix report documentation

### Changed
- A new configuration starts with scheduling off unless `SCHEDULE_ENABLED=true`, `SCHEDULE_INTERVAL` or `GITEA_MIRROR_INTERVAL` turns it on, the same rule the environment loader uses; the built-in default schedule is the daily 22:00 clock schedule the automation card shows, so enabling from the card and the scheduler agree from the first save (#427)

### Fixed
- A GitHub rate limit no longer holds the scheduler lock until the reset (#437)
  - Every rate-limited request used to sleep for the full reset window inside the scheduler run, up to three times per request, so a large sync could keep the lock for hours while every tick logged "Scheduler is already running"; restarting was the only way out and the repositories that failed on the limit needed a manual retry
  - Waits of up to two minutes are still slept off in the request; a longer reset pauses the source instead, the run stops at the next batch or repository, the lock is released and the next run is moved to just after the reset
  - A repository whose attempt failed only because of the rate limit goes back to the status it had before, so the run after the reset picks it up on its own
- The `latest` Docker image tag no longer lags behind a release (#425)
  - A merge and the version bump that follows it land on main seconds apart; both built the image and both pushed `latest`, and on v3.36.1 the older build finished last, so `latest` carried 3.36.0 until the weekly rebuild replaced it
  - The workflow runs one build per ref at a time, `latest` is pushed only by a stable release tag build, main builds push `edge` and the short commit sha, and the security scan looks at the image the run just pushed
- The automation card shows the schedule that actually runs (#427)
  - A fresh install started with scheduling on and a plain 24 hour interval counted from first login, and the card, which only knows clock schedules, showed the 22:00 placeholder as if it were saved; the same misreport hit Docker installs with `GITEA_MIRROR_INTERVAL=8h`
  - When a plain interval is stored (from `SCHEDULE_INTERVAL`, `GITEA_MIRROR_INTERVAL` or an older version) the card says what runs and where it came from, and leaves frequency and start time unset until one is picked
  - The timezone chip shows the stored timezone instead of the browser's, and becomes a one-click switch to the browser timezone when the two differ
- Ignoring an organization stops its repositories from syncing (#429)
  - Ignore Organization only changed the organization row; its mirrored repositories kept syncing and rediscovery kept importing new ones for it
  - The organization's idle repositories are ignored with it (rows in flight or being deleted finish on their own) and restored when it is included again, mirrored ones as mirrored and the rest as imported; rediscovery skips ignored organizations
- Organization cards name the configured destination instead of always saying Gitea (#430)
- The Nix snippets in the README, NIX.md and the deployment guide import the module before enabling `services.gitea-mirror`, and put the flake input in `flake.nix` where it belongs (#426)
- Crash recovery no longer resumes a job that is still running
  - A job older than two hours was treated as interrupted even while it checkpointed every two minutes, so recovery started a second pass over the same repositories alongside the original; the age rule is gone and only a missing or stale checkpoint marks a job interrupted
  - Every completed item is now recorded in the job's checkpoint instead of one in every N, so a real resume skips exactly what was done; progress events are still throttled
  - Concurrent items completing at the same time could overwrite each other's checkpoint; job progress writes are serialized per job
  - A resumed job records a fresh start time
- The same upstream repository is no longer imported twice under two sources that point at the same host
  - Discovery decided what was new by (source, full name), so an organization pinned to a public-only github.com source and a personal github.com token source each inserted their own row for one repository, and both rows mirrored to the same destination in the same scheduler batch
  - Auto import, organization re-discovery and the two import endpoints now identify a repository by its host and full name whichever source lists it; the same name on a different host is still a separate repository
  - A scheduler pass mirrors or syncs one row per upstream repository and logs the duplicate rows it skips, so existing duplicates never run side by side
- A per-organization Mirror Destination equal to the organization's own name is kept instead of being dropped (#416)
  - The editor treated a typed value matching the organization name as "reset to default" and saved no override, which only holds under the preserve strategy; under single-org the default is the destination organization, so the repositories went there
  - The organization card now shows the default for the configured strategy in the preview, the placeholder, the helper text and the reset button, and marks any stored destination as custom
  - The repository destination column shows the organization's override as a repository's default, and pinning a repository to the value the strategy already produces is stored rather than discarded
  - Reset to Default on an organization card clears the override instead of saving the current value again
- Release assets are never duplicated on the destination (#417)
  - Gitea and Forgejo accept any number of attachments with the same name, so two mirror passes that overlapped on one repository both saw an asset as missing and both uploaded it, leaving two, three or five copies
  - Release reconciliation now runs one pass at a time per destination repository, keeps a single copy of each asset, and deletes surplus and stale copies before uploading anything
  - A sync no longer starts on a repository that is already being mirrored or synced, and the mirror path claims the repository in one statement instead of checking and then writing
  - Nothing is uploaded when the destination cannot say which assets a release already has, or when a stale copy could not be removed first
  - The next sync of an affected repository removes the surplus copies for every release that still gets its assets; releases that have dropped out of the newest-N window keep their duplicates until they are removed by hand
- Fixed metadata mirroring authentication errors (#68)
  - Changed field checking from `username` to `defaultOwner` in metadata functions
  - Added proper field validation for all metadata operations
- Fixed automatic mirroring scheduler issues (#72)
  - Improved interval parsing and error handling
- Fixed OIDC authentication 500 errors with Authentik (#73)
  - Added URL validation in Better Auth configuration
  - Prevented undefined URL errors in auth callback
- Fixed SSL certificate handling in Docker (#48)
  - NODE_EXTRA_CA_CERTS no longer gets overridden
  - Proper preservation of custom CA certificates
- Fixed reverse proxy base domain issues (#63)
  - Better handling of custom subdomains
  - Support for trusted origins configuration
- Fixed configuration persistence bugs (#49)
  - Config merging now preserves all fields
  - Retention period settings no longer reset
- Fixed sync failures with improved error handling (#51)
  - Comprehensive error wrapping for all operations
  - Better error messages and logging

### Improved
- Enhanced logging throughout metadata mirroring operations
  - Detailed success/failure messages for each component
  - Configuration details logged for debugging
- Better configuration state management
  - Proper merging of loaded configs with defaults
  - Preservation of user settings on refresh
- Updated documentation
  - Added LFS feature documentation
  - Updated README with new features
  - Enhanced CLAUDE.md with repository status definitions

### Security
- Release assets a repository's owner links by URL are no longer trusted like files on the source. Forgejo lets an owner attach an asset by `external_url`, with any address, and mirroring that repository with release mirroring on sent the source token to that address and stored the response as a release asset on the mirror. These assets now download without the token and only from public addresses, checked again on every redirect. One that points anywhere else is skipped with a warning and does not mark the sync as failed. Assets a Gitea or Forgejo instance hosts itself keep working, private repositories and instances behind another `ROOT_URL` included.
- The GitLab and GitHub destination client checks the address on every request and every redirect, not only when the destination is saved, so a name that later resolves to the cloud metadata address, or a redirect to it, is refused (GHSA-jpcv-7rgv-87p5). A destination token no longer follows a redirect to another host.
- `safeFetch` connects to the address its check saw. It looked the name up a second time for the connection, and could send the request unpinned if that second answer was a blocked address.
- The owner of a mirrored Forgejo repository could run the mirror out of memory with a release asset linked to their own server. The download read whatever that server sent, and a redirect with an endless body kept streaming after the outbound guard had given up on it, because Bun keeps reading a response whose body was cancelled. Linked assets are now capped at 512 MB and 15 minutes and skipped with a warning past either, and every response a download does not use is aborted, which is what closes its connection.

### Documentation
- Links between pages on the docs website work again. They were written as `./page.md`, which the site never served, and Cloudflare Pages answered every unknown path with the homepage, so 38 links quietly led there. Unknown paths now get a 404 page, and a CI check (`scripts/check-docs-links.ts`) fails on links to missing pages or headings
- Corrected pages that said the wrong thing: new repository notifications exist; Gitea and Forgejo sources do mirror releases; the NixOS example imports the module; a bare metal install needs both secrets set and kept; Compose does not run commands in `.env`; the data directory also holds `mirrors/` and `tmp/release-assets/`; Gitea's mirror interval takes hours and minutes, not days, and its default is 8h; the first run steps name the real buttons instead of a setup wizard; OAuth applications are API only; sign-up stays open with `AUTH_ALLOW_SIGNUP`; the MCP bridge is not on npm yet, so it is built from a checkout
- Removed environment variables that were documented but never used: `GITHUB_TYPE`, `GITEA_CREATE_ORG`, `GITEA_FORK_STRATEGY`, `GITEA_TEMPLATE_OWNER`, `GITEA_TEMPLATE_REPO`, `SCHEDULE_TIMEOUT`, `SCHEDULE_LOG_LEVEL`, `SCHEDULE_AUTO_RETRY`, `SCHEDULE_RETRY_ATTEMPTS`, `SCHEDULE_RETRY_DELAY`, `SCHEDULE_CLEANUP_BEFORE_MIRROR`, `SCHEDULE_NOTIFY_ON_FAILURE`, `SCHEDULE_NOTIFY_ON_SUCCESS`, `NON_MIRROR_STRATEGY`, `ORG_CREATION_RETRIES`, `ORG_CREATION_RETRY_DELAY`, `SEQUENTIAL_ORG_CREATION`, `REPO_BATCH_SIZE` and `SYNC_TIMEOUT`. `GITEA_PRESERVE_VISIBILITY` only affects GitHub and GitLab destinations, and `MIRROR_METADATA` from the environment does not switch the four metadata options off
- New docs pages: Tokens and permissions (the scopes each source and destination needs and why), Repositories and organizations (moving mirrors, mirror options, issue state, CSV export, the Storage and Activity pages), Reverse proxy and URLs, Backups and upgrades, and Troubleshooting for the questions that come up most. The docs navigation is regrouped into Getting started, Using it, Operating and Reference, with previous and next links on each page
- The API page now lists every endpoint the app offers to scripts, including moving mirrors, CSV export, retry, organization sync, approving held syncs and status changes. `docs/API.md` points to it, and so does the link on the API Keys card
- `PUBLIC_BETTER_AUTH_URL` is no longer suggested anywhere. It is only read while building from source and fixed into that build, so setting it on a running container did nothing, and `.env.example` no longer sets it
- GitHub tokens are documented with `repo` and `read:org`, which is all the app uses. Reconcile's moved group is documented
- The README is a short overview with a quick start and links to the website. The pages in `docs/` that repeated the website, plus `NIX.md` and `certs/README.md`, now point to it, after their remaining facts moved there
- More pages corrected against the code: SAML sign-in does not work from the UI and is marked so, with the right ACS URL; the OIDC provider's discovery URL is under `/api/auth`; force-push protection does not pause Gitea's own mirror schedule; `/app/certs` must be writable, since a read-only mount stops the container, and a read-only setup through `NODE_EXTRA_CA_CERTS` is described, along with git not reading that variable; the Nix `gitea-mirror-db` helper is no longer suggested; `DESTINATION_PROVIDER` is not checked against a locked destination; and several environment variable rows, including `SCHEDULE_CONCURRENT`, `SCHEDULE_ONLY_MIRROR_UPDATED`, `SKIP_STARRED_ISSUES` and `HEADER_AUTH_ALLOWED_DOMAINS`, now say what the code does
- CI checks the links in every markdown file in the repository, and fails when the app reads an environment variable the reference page does not list, or the page lists one nothing reads
- The contributor docs (`CONTRIBUTING.md`, `CLAUDE.md`, the development workflow, SSO testing and Nix packaging notes) match the code again, and the two shutdown and recovery notes are merged into `docs/SHUTDOWN_AND_RECOVERY.md`

## [3.7.1] - 2025-09-14

### Fixed
- Cleanup archiving for mirror repositories now works reliably (refs #84; awaiting user confirmation).
  - Gitea rejects names violating the AlphaDashDot rule; archiving a mirror now uses a sanitized rename strategy (`archived-<name>`), with a timestamped fallback on conflicts or validation errors.
  - Owner resolution during cleanup no longer uses the GitHub owner by mistake. It prefers `mirroredLocation`, falls back to computed Gitea owner via configuration, and verifies location with a presence check to avoid `GetUserByName` 404s.
- Repositories UI crash resolved when cleanup marked repos as archived.
  - Added `"archived"` to repository/job status enums, fixing Zod validation errors on the Repositories page.

### Changed
- Archiving logic for mirror repos is non-destructive by design: data is preserved, repo is renamed with an archive marker, and mirror interval is reduced (best‑effort) to minimize sync attempts.
- Cleanup service updates DB to `status: "archived"` and `isArchived: true` on successful archive path.

### Notes
- This release addresses the scenario where a GitHub source disappears (deleted/banned), ensuring Gitea backups are preserved even when using `CLEANUP_DELETE_IF_NOT_IN_GITHUB=true` with `CLEANUP_ORPHANED_REPO_ACTION=archive`.
- No database migration required.

## [3.2.6] - 2025-08-09

### Fixed
- Added missing release asset mirroring functionality (APK, ZIP, Binary files)
- Release assets (attachments) are now properly downloaded from GitHub and uploaded to Gitea
- Fixed missing metadata component configuration checks

### Added
- Full support for mirroring release assets/attachments
- Debug logging for metadata component configuration to help troubleshoot mirroring issues
- Download and upload progress logging for release assets

### Improved
- Enhanced release mirroring to include all associated binary files and attachments
- Better visibility into which metadata components are enabled/disabled
- More detailed logging during the release asset transfer process

### Notes
This patch adds the missing functionality to mirror release assets (APK, ZIP, Binary files, etc.) that was reported in Issue #68. Previously only release metadata was being mirrored, now all attachments are properly transferred to Gitea.

## [3.2.5] - 2025-08-09

### Fixed
- Fixed critical authentication issue in releases mirroring that was still using encrypted tokens
- Added missing repository existence check for releases mirroring function
- Fixed "user does not exist [uid: 0]" error specifically affecting GitHub releases synchronization

### Improved
- Enhanced releases mirroring with duplicate detection to avoid errors on re-runs
- Better error handling and logging for release operations with [Releases] prefix
- Added individual release error handling to continue mirroring even if some releases fail

### Notes
This patch completes the authentication fixes started in v3.2.4, specifically addressing the releases mirroring function that was accidentally missed in the previous update.

## [3.2.4] - 2025-08-09

### Fixed
- Fixed critical authentication issue causing "user does not exist [uid: 0]" errors during metadata mirroring (Issue #68)
- Fixed inconsistent token handling across Gitea API calls
- Fixed metadata mirroring functions attempting to operate on non-existent repositories
- Fixed organization creation failing silently without proper error messages

### Added
- Pre-flight authentication validation for all Gitea operations
- Repository existence verification before metadata mirroring
- Graceful fallback to user account when organization creation fails due to permissions
- Authentication validation utilities for debugging configuration issues
- Diagnostic test scripts for troubleshooting authentication problems

### Improved
- Enhanced error messages with specific guidance for authentication failures
- Better identification and logging of permission-related errors
- More robust organization creation with retry logic and better error handling
- Consistent token decryption across all API operations
- Clearer error reporting for metadata mirroring failures

### Security
- Fixed potential exposure of encrypted tokens in API calls
- Improved token handling to ensure proper decryption before use

## [3.2.0] - 2025-07-31

### Fixed
- Fixed Zod validation error in activity logs by correcting invalid "success" status values to "synced"
- Resolved activity fetch API errors that occurred after mirroring operations

### Changed
- Improved error handling and validation for mirror job status tracking
- Enhanced reliability of organization creation and mirroring processes

### Internal
- Consolidated Gitea integration modules for better maintainability
- Improved test coverage for mirror operations

## [3.1.1] - 2025-07-30

### Fixed
- Various bug fixes and stability improvements

## [3.1.0] - 2025-07-21

### Added
- Support for GITHUB_EXCLUDED_ORGS environment variable to filter out specific organizations during discovery
- New textarea UI component for improved form inputs in configuration

### Fixed
- Fixed test failures related to mirror strategy configuration location
- Corrected organization repository routing logic for different mirror strategies
- Fixed starred repositories organization routing bug
- Resolved SSO and OIDC authentication issues

### Improved
- Enhanced organization configuration for better repository routing control
- Better handling of mirror strategies in test suite
- Improved error handling in authentication flows

## [3.0.0] - 2025-07-17

### 🔴 Breaking Changes
- **Authentication System Overhaul**: Migrated from JWT to Better Auth session-based authentication
- **Login Method Changed**: Users now log in with email instead of username
- **Environment Variables**: `JWT_SECRET` renamed to `BETTER_AUTH_SECRET`, new `BETTER_AUTH_URL` required
- **API Endpoints**: Authentication endpoints moved from `/api/auth/login` to `/api/auth/[...all]`

### Added
- **Token Encryption**: All GitHub and Gitea tokens now encrypted with AES-256-GCM
- **SSO/OIDC Support**: Enterprise authentication with OAuth providers (Google, Azure AD, Okta, Authentik, etc.)
- **Header Authentication**: Support for reverse proxy authentication headers (Authentik, Authelia, Traefik Forward Auth)
- **OAuth Provider**: Gitea Mirror can act as an OIDC provider for other applications
- **Automated Migration**: Docker containers auto-migrate from v2 to v3
- **Session Management**: Improved security with session-based authentication
- **Database Migration System**: Drizzle Kit for better schema management
- **Zod v4 Compatibility**: Updated to Zod v4 for schema validation

### Improved
- **Security**: Enhanced error handling and security practices throughout
- **Documentation**: Comprehensive migration guide for v2 to v3 upgrade
- **User Management**: Better Auth provides improved user lifecycle management
- **Database Schema**: Optimized with proper indexes and relationships
- **Password Hashing**: Using bcrypt via Better Auth for secure password storage

### Fixed
- Mirroring issues for starred repositories
- Various security vulnerabilities in authentication system
- Improved error handling across all API endpoints

### Migration Required
- All users must re-authenticate after upgrade
- Existing tokens will be automatically encrypted
- Database schema updates applied automatically
- See [Migration Guide](https://github.com/RayLabsHQ/gitea-mirror/blob/1e06e2bd4b7e034ed43187817fbdbb07865da3b3/MIGRATION_GUIDE.md) for detailed instructions

## [2.22.0] - 2025-07-07

### Added
- Comprehensive mobile and responsive design support across the entire application
- New drawer UI component for enhanced mobile navigation
- Mobile-specific layouts for major components (ActivityLog, Header, Organization, Repository)
- Mobile screenshots in documentation showcasing responsive design

### Improved
- Enhanced mobile user experience with optimized layouts for smaller screens
- Updated organization list cards with better mobile responsiveness
- Better touch interaction support throughout the application

### Fixed
- Type definition issues resolved
- Removed unnecessary console.log statements

### Documentation
- Updated README with mobile usage instructions and screenshots
- Added mobile-specific documentation sections

## [2.20.1] - 2025-07-07

### Fixed
- Fixed mixed mode organization strategy not persisting after page refresh
  - Added missing "mixed" case handler in GiteaConfigForm component
  - Enhanced getMirrorStrategy function to properly detect mixed mode configuration
- Updated dependencies to latest versions

## [2.20.0] - 2025-07-07

### Changed
- **BREAKING**: Repository moved from `arunavo4/gitea-mirror` to `RayLabsHQ/gitea-mirror`
- Docker images now hosted at `ghcr.io/raylabshq/gitea-mirror`
- Updated all repository references and links to new organization
- License changed from MIT to GNU General Public License v3.0

### Fixed
- Updated GitHub API endpoint for version checking to use new repository location
- Corrected all documentation references to point to RayLabsHQ organization

### Security
- Removed test security script after confirming vulnerability resolution
- Updated base Docker image to version 1.2.18-alpine

### Documentation
- Added repository migration notice in README
- Updated quickstart guide with new repository URLs
- Updated LXC deployment documentation with new repository location

## [2.18.0] - 2025-06-24

### Added
- Fourth organization strategy "Mixed Mode" that combines aspects of existing strategies
  - Personal repositories go to a single configurable organization
  - Organization repositories preserve their GitHub organization structure
- "Override Options" info button in Organization Strategy component explaining customization features
  - Organization overrides via edit buttons on organization cards
  - Repository overrides via inline destination editor
  - Starred repositories behavior and priority hierarchy

### Improved
- Simplified mixed strategy implementation to reuse existing database fields
- Enhanced organization strategy UI with comprehensive override documentation
- Better visual indicators for the new mixed strategy with orange color theme

## [2.17.0] - 2025-06-24

### Added
- Custom destination control for individual repositories with inline editing
- Organization-level destination overrides with visual destination editor
- Personal repositories organization override configuration option
- Visual indicators for starred repositories (⭐ icon) in repository list
- Repository-level destination override API endpoint
- Destination customization priority hierarchy system
- "View on Gitea" buttons for organizations with smart tooltip states

### Changed
- Enhanced repository table with destination column showing both GitHub org and Gitea destination
- Updated organization cards to display custom destinations with visual indicators
- Improved getGiteaRepoOwnerAsync to support repository-level destination overrides

### Improved
- Better visual feedback for custom destinations with badges and inline editing
- Enhanced user experience with hover-based edit buttons
- Comprehensive destination customization documentation in README

## [2.16.3] - 2025-06-20

### Added
- Custom 404 error page with helpful navigation links
- HoverCard components for better UX in configuration forms

### Improved
- Replaced popover components with hover cards for information tooltips
- Enhanced user experience with responsive hover interactions

## [2.16.2] - 2025-06-17

### Added
- Bulk actions for repository management with selection support

### Improved
- Enhanced organization card display with status badges and improved layout

## [2.16.1] - 2025-06-17

### Improved
- Improved repository owner handling and mirror strategy in Gitea integration
- Updated label for starred repositories organization for consistency

## [2.16.0] - 2025-06-17

### Added
- Enhanced OrganizationConfiguration component with improved layout and metadata options
- New GitHubMirrorSettings component with better organization and flexibility
- Enhanced starred repositories content selection and improved layout

### Improved
- Enhanced configuration interface layout and spacing across multiple components
- Streamlined OrganizationStrategy component with cleaner imports and better organization
- Improved responsive layout for larger screens in configuration forms
- Better icon usage and clarity in configuration components
- Enhanced tooltip descriptions and component organization
- Improved version comparison logic in health API
- Enhanced issue mirroring logic for starred repositories

### Fixed
- Fixed mirror to single organization functionality
- Resolved organization strategy layout issues
- Cleaned up unused imports across multiple components

### Refactored
- Simplified component structures by removing unused imports and dependencies
- Enhanced layout flexibility in GitHubConfigForm and GiteaConfigForm components
- Improved component organization and code clarity
- Removed ConnectionsForm and useMirror hook for better code organization

## [2.14.0] - 2025-06-17

### Added
- Enhanced UI components with @radix-ui/react-accordion dependency for improved configuration interface

### Fixed
- Mirror strategies now properly route repositories based on selected strategy
- Starred repositories now correctly go to the designated starred repos organization
- Organization routing for single-org and flat-user strategies

### Improved
- Documentation now explains all three mirror strategies (preserve, single-org, flat-user)
- Added detailed mirror strategy configuration guide
- Updated CLAUDE.md with mirror strategy architecture information
- Enhanced Docker Compose development configuration

## [2.13.2] - 2025-06-15

### Improved
- Enhanced documentation design and layout
- Updated README with improved formatting and content

## [2.13.1] - 2025-06-15

### Added
- Docker Hub authentication for Docker Scout security scanning
- Comprehensive Docker workflow consolidation with build, push & security scan

### Improved
- Enhanced CI/CD pipeline reliability with better error handling
- Updated Bun base image to latest version for improved security
- Migrated from Trivy to Docker Scout for more comprehensive security scanning
- Enhanced Docker workflow with wait steps for image availability

### Fixed
- Docker Scout action integration issues and image reference problems
- Workflow reliability improvements with proper error handling
- Security scanning workflow now continues on security issues without failing the build

### Changed
- Updated package dependencies to latest versions
- Consolidated multiple Docker workflows into single comprehensive workflow
- Enhanced security scanning with Docker Scout integration

## [2.13.0] - 2025-06-15

### Added
- Enhanced Configuration Interface with collapsible components and improved organization strategy UI
- Wiki Mirroring Support in configuration settings
- Auto-Save Functionality for all config forms, eliminating manual save buttons
- Live Refresh functionality with configuration status hooks and enhanced UI components
- Enhanced API Config Handling with mapping functions for UI and database structures
- Secure Error Responses with createSecureErrorResponse for consistent error handling
- Automatic Database Cleanup feature with configuration options and API support
- Enhanced Job Recovery with improved database schema and recovery mechanisms
- Fork tags to repository UI and enhanced organization cards with repository breakdown
- Skeleton loaders and better loading state management across the application

### Improved
- Navigation context and component loading states across the application
- Card components alignment and styling consistency
- Error logging and structured error message parsing
- HTTP client standardization across the application
- Database initialization and management processes
- Visual consistency with updated icons and custom logo integration

### Fixed
- Repository mirroring status inconsistencies
- Organizations getting stuck on mirroring status when empty
- JSON parsing errors and improved error handling
- Broken documentation links in README
- Various UI contrast and alignment issues

### Changed
- Migrated testing framework to Bun and updated test configurations
- Implemented graceful shutdown and enhanced job recovery capabilities
- Replaced SiGitea icons with custom logo
- Updated various dependencies for improved stability and performance

## [2.12.0] - 2025-01-27

### Fixed
- Fixed SQLite "no such table: mirror_jobs" error during application startup
- Implemented automatic database table creation during database initialization
- Resolved database schema inconsistencies between development and production environments

### Improved
- Enhanced database initialization process with automatic table creation and indexing
- Added comprehensive error handling for database table creation
- Integrated database repair functionality into application startup for better reliability

## [2.5.3] - 2025-05-22

### Added
- Enhanced JWT_SECRET handling with auto-generation and persistence for improved security
- Updated Proxmox LXC deployment instructions and replaced deprecated script

## [2.5.2] - 2024-11-22

### Fixed
- Fixed version information in health API for Docker deployments by setting npm_package_version environment variable in entrypoint script

## [2.5.1] - 2024-10-01

### Fixed
- Fixed Docker entrypoint script to prevent unnecessary `bun install` on container startup
- Removed redundant dependency installation in Docker containers for pre-built images
- Fixed "PathAlreadyExists" errors during container initialization

### Changed
- Improved database initialization in Docker entrypoint script
- Added additional checks for TypeScript versions of database management scripts

## [2.5.0] - 2024-09-15

Initial public release with core functionality:

### Added
- GitHub to Gitea repository mirroring
- User authentication and management
- Dashboard with mirroring statistics
- Configuration management for mirroring settings
- Support for organization mirroring
- Automated mirroring with configurable schedules
- Docker multi-architecture support (amd64, arm64)
- LXC container deployment scripts
