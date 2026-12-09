import type { UseCaseTranslations } from "./types";

const translations: UseCaseTranslations = {
  title: "Gitea Mirror 使用场景",
  description:
    "用 Gitea Mirror 备份和迁移仓库的分步指南：GitHub、GitLab 和 Codeberg 源平台，Helm、Proxmox、Unraid 以及 API。",
  groups: {
    "Backing up": "备份",
    "Other sources and destinations": "其他源平台和目标平台",
    "Moving to your own server": "迁移到自己的服务器",
    "Installing and running": "安装与运行",
  },
  cases: {
    "backup-github-repositories": {
      title: "备份 GitHub 仓库",
      summary: "把 GitHub 仓库持续镜像到自托管的 Gitea，即使 GitHub 出了问题，您的业余项目也安然无恙。",
      painPoint: "家庭实验室玩家依赖 GitHub 的可用性，但又想要一份保留历史、元数据和 LFS 文件的本地备份。",
      outcome: "自动同步会完整记录仓库历史、元数据和文件存储，让您始终有一份最新的本地副本。",
      tags: ["冗余", "持续同步", "家庭实验室"],
    },
    "deploy-with-helm-chart": {
      title: "用 Helm Chart 部署",
      summary: "借助持续维护的 Helm Chart，几条命令就能把项目装到 Kubernetes 上，让备份镜像稳定运转。",
      painPoint: "自托管用户想要可复现的 Git 备份，又不想为每个集群、每次升级手写清单文件。",
      outcome: "带版本的 Helm values 记录备份配置，重新部署和升级都快速、可脚本化、风险低。",
      tags: ["Kubernetes", "Helm", "家庭实验室"],
    },
    "proxmox-lxc-homelab": {
      title: "在 Proxmox LXC 上快速部署",
      summary: "运行一行命令的 Proxmox VE 脚本，在调校好的 LXC 容器中启动 gitea-mirror，为实验室做备份。",
      painPoint: "Proxmox 家庭实验室玩家想要可重复的 Git 备份，又不想手动配置容器、卷和服务。",
      outcome: "社区脚本会创建容器、安装 Bun 并配置持久化，开机几分钟后就能开始镜像。",
      tags: ["Proxmox", "自动化", "家庭实验室"],
    },
    "sync-github-to-self-hosted-gitea": {
      title: "把 GitHub 同步到自托管的 Gitea",
      summary: "运行持续镜像，让家庭实验室里的 Gitea 实例与 GitHub 保持同步，无需手动拉取。",
      painPoint: "爱折腾的人想让本地 Gitea 保持同步，但 `git pull --mirror` 的 cron 任务一遇到元数据和新仓库就出问题。",
      outcome: "Gitea Mirror 自动发现仓库、同步元数据并遵守同步间隔，让局域网里的副本每小时都与上游一致。",
      tags: ["持续同步", "自托管", "家庭实验室"],
    },
    "preserve-github-history": {
      title: "永久保存 GitHub 历史",
      summary: "把提交历史、Issue 和 Release 归档到 Gitea，即使账号被注销或仓库被删除，业余项目也能留存下来。",
      painPoint: "家庭实验室的归档爱好者担心 SaaS 的变动抹掉多年的心血，可手动导出又会漏掉元数据和 LFS 文件。",
      outcome: "定时镜像连同元数据快照一起记录完整历史，给您一份自己掌控、可以离线隔离的归档。",
      tags: ["归档", "元数据", "家庭实验室"],
    },
    "github-backup-automation": {
      title: "自动化 GitHub 备份",
      summary: "用基于策略的定时计划、健康检查和告警取代脆弱的脚本，让 Git 备份名副其实。",
      painPoint: "Cron 任务和 Shell 脚本会悄无声息地失败，等到最需要恢复时，手里只有过时的镜像。",
      outcome: "Gitea Mirror 跟踪同步状态、重试失败的任务并提供健康检查端点，每一次备份都值得信赖。",
      tags: ["自动化", "可观测性", "家庭实验室"],
    },
    "starred-repos-collection": {
      title: "打造加星仓库收藏库",
      summary: "把加星的 GitHub 项目镜像到您自己的 Gitea 收藏库，即使上游消失，收藏也依然可以浏览。",
      painPoint: "收藏者给几十个仓库加了星，但所有者一删除或改名就找不到了，也没有离线副本。",
      outcome: "加星收集功能把每个加星的仓库汇集到一个专门的 Gitea 组织，元数据完整保留，方便长期钻研。",
      tags: ["收藏整理", "自动化", "家庭实验室"],
    },
    "vendor-lock-in-prevention": {
      title: "随时准备离开 GitHub",
      summary: "保持一个始终最新的镜像，一旦政策有变，随时可以从 GitHub 转向自托管工具。",
      painPoint: "独立开发者担心价格、认证方式或服务条款的变动，却没有一个能立刻切换过去的实时备用方案。",
      outcome: "有了持续镜像，您可以把 DNS 切到 Gitea、继续在本地工作，并在不停机的情况下评估其他方案。",
      tags: ["摆脱厂商锁定", "业务连续性", "家庭实验室"],
    },
    "migrate-github-to-gitea": {
      title: "从 GitHub 迁移到 Gitea",
      summary: "把仓库、Issue、PR、Release 和 Wiki 迁移到自托管的 Gitea，两个平台并行运行，直到切换稳定落地。",
      painPoint: "一次性迁移只复制了代码，其他一切都丢了，所以团队几周之内又回到了 GitHub。",
      outcome: "持续更新的镜像带着整个项目过来，等读取和 CI 都已经在 Gitea 上运行，再切换默认平台。",
      tags: ["迁移", "自托管", "元数据"],
    },
    "mirror-git-lfs-repositories": {
      title: "镜像 Git LFS 仓库",
      summary: "让 LFS 对象随镜像一起过来；当损坏的 LFS 存储卡住整个迁移时，按仓库关闭 LFS。",
      painPoint: "一个缺失 LFS 对象的仓库会让它的整个 Gitea 迁移失败，而全局的 LFS 开关只能全开或全关。",
      outcome: "按仓库覆盖设置，能镜像 LFS 内容的就镜像，不能的就跳过，不落下任何一个仓库。",
      tags: ["Git LFS", "覆盖设置", "故障排查"],
    },
    "github-api-rate-limits": {
      title: "应对 GitHub API 速率限制",
      summary: "了解每小时 5,000 次请求的额度对镜像意味着什么，以及为什么条件请求让频繁同步几乎不花额度。",
      painPoint: "跨几百个仓库、以元数据为主的同步可能耗尽每小时的 API 额度，让简单的镜像工具卡住。",
      outcome: "基于 ETag 的条件请求把没有变化的响应变成免费的 304，同步成本取决于变化了多少，而不是检查得多频繁。",
      tags: ["GitHub API", "性能", "定时计划"],
    },
    "mirror-github-issues-pull-requests": {
      title: "镜像 Issue 和 Pull Request",
      summary: "把 Issue 讨论串、代码审查意见、Release 和 Wiki 带到 Gitea，平台之间不一致的地方如实转换。",
      painPoint: "克隆能保留提交，却会丢掉 Issue 和 PR 的历史，而项目真正的知识就在那里。",
      outcome: "Issue 以原生 Gitea Issue 的形式到达，PR 则变成带标签、可搜索的记录，提交和合并状态完整保留。",
      tags: ["元数据", "Issue", "Pull Request"],
    },
    "unraid-github-backup": {
      title: "在 Unraid 上备份 GitHub",
      summary: "安装 Unraid 模板，指向您已经在运行的 Gitea 容器，把 GitHub 备份纳入日常的 appdata 备份流程。",
      painPoint: "Unraid 用户已经有硬件，Gitea 也在运行，但手动配置 GitHub 备份就意味着要写脚本和 cron 任务。",
      outcome: "模板只需要一个端口和一个 appdata 目录，容器会自己生成密钥，定时运行、自动发现新仓库的备份就跑在您已经在管理的 NAS 上。",
      tags: ["Unraid", "Docker", "家庭实验室"],
    },
    "mirror-gitlab-to-gitea": {
      title: "把 GitLab 项目镜像到 Gitea",
      summary: "把源平台指向 gitlab.com 或您自己的 GitLab，按计划把项目、群组和子群组镜像到 Gitea。",
      painPoint: "只支持 GitHub 的工具够不着 GitLab 上的项目，手动创建的拉取镜像也不会发现新项目。",
      outcome: "通过 API 发现 GitLab 项目，连同分支、标签、Wiki 和 LFS 一起镜像，并像 GitHub 仓库一样保持同步。",
      tags: ["GitLab", "源平台"],
    },
    "backup-codeberg-forgejo-repositories": {
      title: "备份 Codeberg 和 Forgejo 仓库",
      summary: "把 Gitea 或 Forgejo 实例（包括 Codeberg）用作源平台；反方向时，把 Forgejo 作为独立的目标平台类型。",
      painPoint: "只支持 GitHub 的备份流程容不下 Codeberg 或另一台 Gitea 上的代码，Forgejo 也只能假装自己是 Gitea。",
      outcome: "任何 Gitea 或 Forgejo 主机都可以作为源平台，Forgejo 是一个独立的目标平台类型，每条记录都会记住自己被镜像到了哪里。",
      tags: ["Codeberg", "Forgejo"],
    },
    "mirror-to-github-or-gitlab": {
      title: "把仓库镜像到 GitHub 或 GitLab",
      summary: "把 GitHub 或 GitLab 设为目标平台（测试版）：推送引擎保留一份裸克隆，每次同步都以 force 和 prune 方式推送分支和标签。",
      painPoint: "GitHub 没有拉取镜像 API，GitLab 则把它放在付费版里，所以想在托管服务上存一份副本，就得靠脚本和 cron。",
      outcome: "仓库会在目标平台上自动创建，每次同步都被覆盖为与源平台一致，清理时通过主机的 API 归档或删除。",
      tags: ["推送引擎", "GitHub", "GitLab"],
    },
    "automate-mirrors-with-the-api": {
      title: "用 API 自动化镜像",
      summary: "创建一个 API 密钥，从脚本或 CI 任务中添加仓库、启动镜像，不打开仪表盘也能轮询状态。",
      painPoint: "新仓库只能等下一次定时导入，流水线也没办法让镜像赶紧跟上。",
      outcome: "放在 x-api-key 请求头里的密钥可以调用界面使用的所有端点，过期时间和吊销都在配置页面中管理。",
      tags: ["API", "CI/CD", "自动化"],
    },
    "adopt-existing-gitea-mirrors": {
      title: "接管已有的 Gitea 镜像",
      summary: "核对功能会对比 Gitea 和数据库，接管手动或用旧工具创建的镜像，并重置镜像已经不在的记录。",
      painPoint: "没有数据库记录的镜像，同步和清理都看不见它；而恢复出来的数据库里列出的仓库，其实早已在 Gitea 上。",
      outcome: "试运行把目标平台上的仓库分成四组，两项可选的修复让数据库记录和镜像重新对齐，不删除任何东西。",
      tags: ["核对", "恢复", "维护"],
    },
    "control-release-asset-storage": {
      title: "控制 Release 附件的存储",
      summary: "保留每个镜像 Release 的发布说明，但只为最新的几个上传二进制文件，可以全局设置，也可以按组织和仓库设置。",
      painPoint: "一个每两周为五个平台发布构建的项目，会让 Release 镜像变成几个 GB 没人会运行的安装包。",
      outcome: "两个独立的上限分别决定 Gitea 上保留多少个 Release、其中多少个带附件；另有一个可选开关，会把较旧 Release 的附件也删掉。",
      tags: ["Release", "存储", "覆盖设置"],
    },
  },
  text: {
    Guides: "指南",
    "Walkthroughs for the jobs people use Gitea Mirror for. Each one says what to set up and what to expect, including the limits. For every setting, see the documentation.":
      "Gitea Mirror 常见用途的分步讲解。每篇都会说明要设置什么、能得到什么结果，也包括有哪些限制。每个设置的详细说明请参见[文档](/docs/)。",
    "Missing a guide for your setup? Ask in the discussions or open a pull request.":
      "没有找到适合您环境的指南？[到讨论区提问](https://github.com/RayLabsHQ/gitea-mirror/discussions)，或者提交一个 Pull Request。",
  },
};

export default translations;
