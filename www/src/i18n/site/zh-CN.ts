import type { SiteText } from './en';

const zhCN: SiteText = {
  meta: {
    title: 'Gitea Mirror：自托管的 GitHub 备份，存到 Gitea 或 Forgejo',
    description:
      '将 GitHub、GitLab、Gitea、Forgejo、Gitee 和普通 Git 仓库镜像到您自己的 Gitea 或 Forgejo，包括 Issue、Pull Request、Release、Wiki 和 LFS。免费开源，支持 Docker 和 Helm 部署。',
    keywords:
      'github 备份, 自托管 github 备份, github 迁移到 gitea, gitlab 迁移到 gitea, gitea 镜像, forgejo 镜像, codeberg 备份, git 镜像, 仓库备份, github 灾难恢复, github 备份 docker, helm chart, 自托管 git',
    ogImageAlt:
      'Gitea Mirror。您的仓库，在您自己的服务器上。把 GitHub 和 GitLab 备份到自己的 Gitea 或 Forgejo，旁边是仪表盘的截图',
    featureList: [
      '定时镜像到 Gitea 或 Forgejo',
      '支持 GitHub、GitLab、Gitea、Forgejo、Gitee（测试版）和 Git URL 源平台',
      'Issue、Pull Request、Release、Wiki 和 LFS',
      '强制推送检测，支持审批，或可恢复的快照',
      '通知发送到 ntfy、Apprise、Gotify 或 webhook',
      '推送镜像到 GitHub 和 GitLab（测试版）',
      'REST API、API 密钥和 MCP 服务器',
      '支持 Docker、Helm、Nix 和 Proxmox 安装',
    ],
  },

  header: {
    home: 'Gitea Mirror 首页',
    mainNav: '主导航',
    nav: {
      coverage: '镜像内容',
      install: '安装',
      docs: '文档',
      guides: '指南',
      compare: '对比',
    },
    openMenu: '打开菜单',
    closeMenu: '关闭菜单',
    installWithDocker: '用 Docker 安装',
    language: '语言',
    lightMode: '切换到浅色模式',
    darkMode: '切换到深色模式',
    github: 'GitHub 上的 Gitea Mirror',
    githubStars: 'GitHub 上的 Gitea Mirror，{stars} 颗星',
  },

  footer: {
    about: '将 GitHub、GitLab、Gitea、Forgejo 和 Gitee 的仓库镜像到由您掌控的 Gitea 或 Forgejo 服务器。',
    product: '产品',
    reference: '参考',
    project: '项目',
    links: {
      documentation: '文档',
      quickstart: '快速入门',
      guides: '指南',
      compare: '对比',
      faq: '常见问题',
      sources: '源平台',
      destinations: '目标平台',
      environment: '环境变量',
      api: 'API',
      mcp: 'MCP 服务器',
      github: 'GitHub',
      releases: '版本发布',
      discussions: '讨论区',
      issue: '报告问题',
    },
    license: '© {year} Gitea Mirror。基于 [AGPL-3.0](https://github.com/RayLabsHQ/gitea-mirror/blob/main/LICENSE) 的自由软件。',
    madeBy: '由 [RayLabs](https://raylabs.io) 开发',
  },

  hero: {
    title: ['您的仓库，', '在您自己的服务器上。'],
    tagline: '把 GitHub 和 GitLab 备份到您自己的 Gitea 或 Forgejo。',
    lede: 'Gitea Mirror 把仓库复制到您运行的服务器上，并按定时计划保持同步。还会带上 Wiki 和 LFS，从 GitHub、GitLab、Gitea 和 Forgejo 带上 Issue 和 Pull Request，从 GitHub、Gitea 和 Forgejo 带上 Release。',
    install: '用 Docker 安装',
    github: '在 GitHub 上查看',
    license: '基于 AGPL-3.0 免费开源。',
  },

  release: {
    latest: '最新版本 {tag}',
    latestAgo: '最新版本 {tag}，{when}',
    end: '。',
  },

  screens: {
    label: '应用的页面',
    tabs: {
      dashboard: {
        label: '仪表盘',
        short: '仪表盘',
        alt: '仪表盘：已镜像的仓库数量、上次同步的时间、各仓库及其状态，以及最近的活动',
      },
      repositories: {
        label: '仓库',
        short: '仓库',
        alt: '仓库页面：每个仓库的目标位置、状态和上次镜像时间，每行都有一个“同步”按钮',
      },
      organizations: {
        label: '组织',
        short: '组织',
        alt: '组织页面：每个组织及其角色、源平台、目标位置、仓库数量和镜像状态',
      },
      storage: {
        label: '存储',
        short: '存储',
        alt: '存储页面：镜像占用的空间及其构成，以及每个仓库的大小和条形图',
      },
      configuration: {
        label: '配置',
        short: '配置',
        alt: '配置页面的“连接配置”标签页：导入仓库所用的源平台，以及 Gitea 连接',
      },
      activity: {
        label: '活动日志',
        short: '活动',
        alt: '活动日志：每次运行一行，展开的运行显示失败的仓库、错误信息和重试按钮',
      },
    },
  },

  coverage: {
    title: '会镜像哪些内容',
    lede: '代码总会完整复制过来。其他内容取决于源平台的 API 提供什么，下面按源平台逐一列出。',
    pullRequests:
      '**Pull Request 以 Issue 的形式导入。** Gitea 的 API 无法导入已有的 Pull Request，所以每个 Pull Request 都会变成一个 Issue，列出它的作者、分支、提交和改动的文件。',
    destinations:
      '**目标平台。** Gitea 和 Forgejo 会得到包含表中全部内容的拉取镜像。GitHub 和 GitLab（测试版）只接收分支和 Git 标签，每次同步都会覆盖。',
    sourcesLink: '各源平台的详细说明',
    destinationsLink: '目标平台',
    caption: '各源平台可以镜像的内容',
    mirroredFrom: '镜像来源',
    rows: {
      code: { label: '代码、分支和 Git 标签', detail: '' },
      wiki: { label: 'Wiki', detail: '' },
      lfs: { label: 'LFS 对象', detail: '' },
      releases: { label: 'Release 及其附件', detail: '' },
      issues: { label: 'Issue、标签和里程碑', detail: '' },
      pullRequests: { label: 'Pull Request', detail: '以 Issue 形式复制' },
      organizations: { label: '组织和已加星的仓库', detail: '' },
      discovery: { label: '每次同步时发现新仓库', detail: '' },
      forcePush: { label: '强制推送检测', detail: '' },
    },
    yes: '是',
    no: '否',
    beta: '测试版',
    note: '“Gitea, Forgejo” 一列也包括 Codeberg。Git URL 指任何可以通过 http(s) 克隆的主机，目前为测试版。',
  },

  protection: {
    title: '在同步之前发现被改写的历史',
    lede: 'GitHub 上的一次强制推送可能会丢掉提交。普通镜像会跟着同步，旧的历史就没了。Gitea Mirror 在它运行的每次同步之前，会把各分支的最新提交与 GitHub 对比。当某个分支回退、分叉或消失时，它会按您选择的方式处理。',
    modes: {
      smart: { name: '智能', note: '默认', body: '先把当前镜像保存为 git bundle，再同步。' },
      block: { name: '阻止并审批', note: '', body: '暂停同步，直到您批准或忽略。' },
      always: { name: '始终备份', note: '', body: '每次同步前都做快照，无论历史是否被改写。占用磁盘最多。' },
    },
    scope:
      '它适用于 GitHub 源平台和 Gitea Mirror 自己运行的同步。Gitea 和 Forgejo 还会按各自的定时计划拉取每个镜像，如果它们先拉到了改写后的历史，就不会被发现。有一项设置可以[关闭这个定时计划](/docs/force-push-protection/#turning-off-giteas-own-schedule)。',
    unchecked: '如果因为速率限制或网络错误而无法完成检查，同步会照常进行。[检测原理](/docs/force-push-protection/)',
    alt: '应用中的“强制推送与破坏性更新保护”卡片，针对 GitHub 上的强制推送有四个选项：“关闭”“始终备份”“智能”和“阻止并审批”。当前选中“智能”。',
    caption: '应用中的这项设置，位于“配置”的“自动化”标签页。',
    restore: {
      title: '找回旧的历史',
      body: '在应用中恢复快照，它的分支和标签会放进镜像旁边的一个新私有仓库。镜像保持不变，新仓库的 Actions 是关闭的，所以旧代码中的任何内容都不会自行运行。',
      link: '[恢复快照](/docs/force-push-protection/#restoring-a-snapshot)',
      alt: '应用中某个仓库的“快照”对话框，列出四个快照。每个快照都显示时间、大小、分支和标签数量、创建原因，以及“恢复”按钮。',
      caption: '从仓库菜单打开的快照列表。',
    },
  },

  automation: {
    title: '自动保持同步',
    lede: '只需设置一次。之后只有在需要处理时，它才会通知您。',
    items: {
      schedule: {
        title: '按定时计划运行',
        body: '从每小时一次到每天一次，从您选定的时间开始。Gitea 也会按自己的间隔刷新每个镜像。',
      },
      discovery: {
        title: '自动纳入新仓库',
        body: '自动导入会在每次同步时发现源平台上的新仓库，自动镜像会为它们创建镜像。',
      },
      restart: {
        title: '重启后接着运行',
        body: '因重启或崩溃而中断的任务会在应用再次启动时恢复，停机期间错过的运行也会在那时补上。',
      },
      alerts: {
        title: '出错时通知您',
        body: '同步失败，或 Gitea 停止更新的镜像，都可以通过 ntfy、Apprise、Gotify 或自己的 webhook 发出提醒。',
      },
    },
    alt: '应用中的“自动同步”卡片：每天晚上 10 点运行的定时计划，并开启了新仓库的自动导入和自动镜像',
    caption: '“自动同步”卡片，位于“配置”的“自动化”标签页。',
  },

  cron: {
    title: '为什么不用 cron 任务加 `git clone --mirror`？',
    lede: '如果只有几个仓库、只在乎代码，一个脚本就够了。下面是脚本留给您自己处理的部分。',
    topic: '方面',
    scriptColumn: 'Cron 与 `git clone --mirror`',
    appColumn: 'Gitea Mirror',
    scriptLabel: '脚本：',
    appLabel: 'Gitea Mirror：',
    rows: {
      discovery: {
        topic: '发现仓库',
        script: '自己维护列表，手动添加新仓库。',
        app: '开启自动导入后，每次同步都会找到您的账号、组织和已加星列表中的新仓库。',
      },
      metadata: {
        topic: 'Issue、Pull Request、Release',
        script: '留在源平台上。',
        app: '从 GitHub 复制。Release 也可以来自 Gitea 和 Forgejo。',
      },
      wikis: {
        topic: 'Wiki 和 LFS',
        script: '需要单独克隆和额外的命令。',
        app: '与仓库一起镜像。',
      },
      history: {
        topic: '被改写的历史',
        script: '下一次运行会覆盖您的副本。',
        app: '对 GitHub 源平台，在它运行的每次同步之前检查：先做快照，或暂停同步等您批准。',
      },
      failures: {
        topic: '失败',
        script: '除非另加告警，否则悄无声息。',
        app: '按仓库记录日志，并可向 ntfy、Apprise、Gotify 或 webhook 发送提醒。',
      },
      browsing: {
        topic: '浏览',
        script: '磁盘上的一个裸仓库。',
        app: 'Gitea 的网页界面、搜索和克隆地址。',
      },
      credentials: {
        topic: '凭据',
        script: '令牌存放在哪里由您决定。',
        app: '使用 AES-256-GCM 加密存储。',
      },
    },
  },

  also: {
    title: '应用中还有',
    groups: {
      organize: '整理',
      connect: '连接',
      run: '运行',
    },
    items: {
      strategies: {
        title: '镜像策略',
        body: '保留源平台的所属者，把所有仓库放进一个组织，全部放在您自己的账号下，或者两者混用。',
      },
      storage: {
        title: '存储页面',
        body: '每个仓库及其 Release 占用多少空间，在同步时测量。',
      },
      cleanup: {
        title: '清理',
        body: '决定源仓库被删除后，其镜像如何处理：保留、归档或删除。',
      },
      releaseFiles: {
        title: '控制 Release 附件',
        body: '保留每个 Release 的说明，但只为最新的几个上传附件，可全局设置，也可按仓库设置。',
      },
      push: {
        title: '推送到 GitHub 或 GitLab',
        body: '在另一个托管平台上保留第二份副本。仅限分支和 Git 标签，目前为测试版。',
      },
      api: {
        title: 'REST API 和 API 密钥',
        body: '用完全访问或只读的密钥，通过脚本执行导入、镜像和同步。',
      },
      mcp: {
        title: 'MCP 服务器',
        body: '向 Claude、Cursor 或其他 MCP 客户端询问哪些失败了，并启动同步或重试。',
      },
      signIn: {
        title: '登录方式',
        body: '邮箱和密码加两步验证、通过 OIDC 的单点登录，或来自反向代理的请求头。',
      },
      settingsExport: {
        title: '设置导出与导入',
        body: '把设置下载为 JSON 文件，再导入到新的实例中。',
      },
    },
  },

  install: {
    title: '安装',
    lede: 'Gitea Mirror 运行在您的 Gitea 或 Forgejo 服务器旁边。安装之后的所有操作都在浏览器中完成。',
    before: '开始之前',
    needs: [
      '一台能访问的 Gitea 或 Forgejo 服务器，以及它的访问令牌。',
      '源平台的令牌。在 GitHub 上是带有 `repo` 和 `read:org` 权限的 classic 令牌。',
      'Gitea 会自己拉取代码，所以 Gitea 服务器也需要能访问您的源平台。',
    ],
    quickstart: '快速入门',
    tokens: '令牌与权限',
  },

  installation: {
    label: '安装方式',
    fromSource: '从源码构建',
    copy: '复制命令',
    copied: '已复制',
    copyFailed: '无法自动复制。命令已选中，请按 Ctrl+C 或 ⌘C。',
    open: '打开 http://localhost:4321',
    compose: {
      download: '下载 compose 文件',
      start: '启动',
      openText: '创建第一个账号，它会成为管理员，然后在“配置”页面添加源平台和目标平台。',
      note: '数据保存在该文件旁边的 `./data` 中。容器以 1000:1000 运行；如果您的用户不同，请设置 `PUID` 和 `PGID`。',
    },
    docker: {
      start: '启动容器',
      openText: '创建第一个账号，它会成为管理员。如果在反向代理后面运行，请把 BETTER_AUTH_URL 设为您访问时使用的地址。',
      note: '容器镜像支持 amd64 和 arm64，并以非 root 用户运行。包含所有选项的 compose 配置见 [Docker](/docs/deployment/#docker)。',
    },
    helm: {
      install: '安装 chart',
      reach: '访问它',
      note: 'chart 版本与应用版本一致。values、ingress 和 secret 的配置见 [Helm](/docs/deployment/#kubernetes-with-helm)。',
    },
    nix: {
      run: '通过 flake 运行',
      openText: '首次启动时会生成密钥并创建数据库。',
      note: '数据保存在 `~/.local/share/gitea-mirror`，除非设置了 `DATA_DIR`。也提供 NixOS 模块，见 [Nix 和 NixOS](/docs/deployment/#nix-and-nixos)。',
    },
    proxmox: {
      run: '在 Proxmox VE 的 shell 中运行',
      note: '该脚本会创建并配置一个 LXC 容器，由 [Proxmox VE Community Scripts](https://community-scripts.github.io/ProxmoxVE/scripts?id=gitea-mirror) 项目维护。',
    },
    source: {
      build: '克隆并构建',
      secrets: '设置一次两个密钥，然后启动',
      note: '需要 [Bun](https://bun.sh)。在 systemd 下运行的方法见 [使用 Bun 直接部署](/docs/deployment/#bare-metal-with-bun)。',
    },
  },

  problems: {
    title: '为什么要用它',
    all: '全部指南',
    items: {
      access: {
        title: '以防失去 GitHub 的访问权限',
        body: '账号可能被锁定，令牌可能泄露，组织可能被删除。在自己的服务器上保留一份副本，就能保住原本会随之丢失的代码、Issue 和 Release。',
        link: 'GitHub 备份指南',
      },
      depend: {
        title: '留住您依赖的项目',
        body: '您依赖的仓库可能会被归档、下架或改写。镜像您所依赖的组织和已加星的项目，即使它们消失，也能继续工作。',
        link: '已加星仓库指南',
      },
      move: {
        title: '迁移到自己的 Gitea',
        body: '先镜像所有内容，在核对期间保持同步，准备好之后再切换。源平台上不会有任何改动。',
        link: '迁移指南',
      },
    },
  },

  faq: {
    title: '常见问题',
    lede: '这里是简短的回答。其余问题见[完整的常见问题](/docs/faq/)。',
    items: [
      {
        q: '免费吗？',
        a: '免费。Gitea Mirror 以 AGPL-3.0 协议开源，没有付费版本。它和它镜像到的 Gitea 或 Forgejo 服务器都运行在您自己的硬件上。',
      },
      {
        q: '需要先有一台 Gitea 或 Forgejo 服务器吗？',
        a: '需要。Gitea Mirror 在您已经运行的服务器上创建和管理镜像，本身不包含服务器。两者可以运行在同一台机器上。',
      },
      {
        q: '代码最终存放在哪里？',
        a: '在 Gitea 或 Forgejo 中，作为镜像仓库，可以像其他仓库一样浏览和克隆。Gitea Mirror 自身保存它的设置、任务历史和强制推送快照，另外还有用于 GitHub 或 GitLab 推送目标的裸克隆。',
      },
      {
        q: '多久同步一次？',
        a: '按您设定的定时计划，从每小时一次到每天一次，也可以通过 SCHEDULE_INTERVAL 设置任意间隔或 cron 表达式。Gitea 和 Forgejo 也会按自己的间隔刷新每个镜像，默认是 8 小时。',
      },
      {
        q: '支持 GitHub Enterprise 或自托管的 GitLab 吗？',
        a: '支持。把服务器地址填为源平台的实例 URL 即可。启用了数据驻留的 GitHub Enterprise Cloud 需要设置 GH_API_URL 环境变量。',
      },
      {
        q: '可以用于商业环境吗？',
        a: '这是一个社区项目，没有支持合同或 SLA。它适合 homelab 用户、独立开发者，以及习惯自己运维服务的小团队。',
      },
    ],
  },

  closing: {
    title: '在您的 Gitea 旁边运行它',
    body: '启动容器，为源平台和目标平台各添加一个令牌，然后选择要镜像的内容。自 2025 年 5 月起开源，190+ 个版本，AGPL-3.0。',
    quickstart: '阅读快速入门',
    github: '在 GitHub 上查看',
  },
};

export default zhCN;
