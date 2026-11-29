import React, { useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';

type Step = { title: string; command?: string; text?: string };
type Method = { id: string; label: string; steps: Step[]; note: React.ReactNode };

const methods: Method[] = [
  {
    id: 'compose',
    label: 'Docker Compose',
    steps: [
      {
        title: 'Download the compose file',
        command: 'curl -fsSLO https://raw.githubusercontent.com/RayLabsHQ/gitea-mirror/main/docker-compose.alt.yml',
      },
      { title: 'Start it', command: 'docker compose -f docker-compose.alt.yml up -d' },
      {
        title: 'Open http://localhost:4321',
        text: 'Create the first account, which becomes the admin, then add your source and destination on the Configuration page.',
      },
    ],
    note: (
      <>
        Data lives in <code>./data</code> next to the file. The container runs as 1000:1000; set <code>PUID</code> and{' '}
        <code>PGID</code> if your user differs.
      </>
    ),
  },
  {
    id: 'docker',
    label: 'docker run',
    steps: [
      {
        title: 'Start the container',
        command:
          'docker run -d --name gitea-mirror --restart unless-stopped \\\n  -p 4321:4321 --cap-drop ALL \\\n  -v gitea-mirror-data:/app/data \\\n  -e BETTER_AUTH_URL=http://localhost:4321 \\\n  ghcr.io/raylabshq/gitea-mirror:latest',
      },
      {
        title: 'Open http://localhost:4321',
        text: 'Create the first account, which becomes the admin. Behind a reverse proxy, set BETTER_AUTH_URL to the address you use.',
      },
    ],
    note: (
      <>
        The image is built for amd64 and arm64 and runs as a non-root user. See{' '}
        <a href="/docs/deployment/#docker">Docker</a> for compose with every option.
      </>
    ),
  },
  {
    id: 'helm',
    label: 'Helm',
    steps: [
      {
        title: 'Install the chart',
        command:
          'helm upgrade --install gitea-mirror oci://ghcr.io/raylabshq/charts/gitea-mirror \\\n  --namespace gitea-mirror --create-namespace',
      },
      { title: 'Reach it', command: 'kubectl port-forward svc/gitea-mirror 4321:4321 -n gitea-mirror' },
    ],
    note: (
      <>
        The chart version matches the app version. See <a href="/docs/deployment/#kubernetes-with-helm">Helm</a> for
        values, ingress and secrets.
      </>
    ),
  },
  {
    id: 'nix',
    label: 'Nix',
    steps: [
      { title: 'Run it from the flake', command: 'nix run github:RayLabsHQ/gitea-mirror' },
      { title: 'Open http://localhost:4321', text: 'Secrets are generated and the database is created on first start.' },
    ],
    note: (
      <>
        Data goes to <code>~/.local/share/gitea-mirror</code> unless you set <code>DATA_DIR</code>. A NixOS module is
        included; see <a href="/docs/deployment/#nix-and-nixos">Nix and NixOS</a>.
      </>
    ),
  },
  {
    id: 'proxmox',
    label: 'Proxmox LXC',
    steps: [
      {
        title: 'Run this in the Proxmox VE shell',
        command:
          'bash -c "$(curl -fsSL https://raw.githubusercontent.com/community-scripts/ProxmoxVE/main/ct/gitea-mirror.sh)"',
      },
    ],
    note: (
      <>
        The script creates and sets up an LXC container. It is maintained by the{' '}
        <a href="https://community-scripts.github.io/ProxmoxVE/scripts?id=gitea-mirror">Proxmox VE Community Scripts</a>{' '}
        project.
      </>
    ),
  },
  {
    id: 'bun',
    label: 'From source',
    steps: [
      {
        title: 'Clone and build',
        command:
          'git clone https://github.com/RayLabsHQ/gitea-mirror.git\ncd gitea-mirror\nbun run setup\nbun run build',
      },
      {
        title: 'Set the two secrets once, then start',
        command:
          "printf 'BETTER_AUTH_SECRET=%s\\nENCRYPTION_SECRET=%s\\n' \"$(openssl rand -base64 32)\" \"$(openssl rand -base64 32)\" > .env\nbun run start",
      },
    ],
    note: (
      <>
        Needs <a href="https://bun.sh">Bun</a>. See <a href="/docs/deployment/#bare-metal-with-bun">Bare metal with Bun</a>{' '}
        for running it under systemd.
      </>
    ),
  },
];

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // clipboard access can be refused; the command stays selectable
    }
  };

  return (
    <button
      type="button"
      onClick={copy}
      className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-[0.8125rem] font-medium text-code-foreground/80 transition-colors hover:bg-white/10 hover:text-code-foreground"
      aria-label={copied ? 'Copied' : 'Copy command'}
    >
      {copied ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
      <span aria-live="polite">{copied ? 'Copied' : 'Copy'}</span>
    </button>
  );
}

export function Installation() {
  const [active, setActive] = useState(methods[0].id);
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const method = methods.find((m) => m.id === active) ?? methods[0];

  const onKeyDown = (e: React.KeyboardEvent, index: number) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    const next = (index + (e.key === 'ArrowRight' ? 1 : -1) + methods.length) % methods.length;
    setActive(methods[next].id);
    tabRefs.current[next]?.focus({ preventScroll: true });
  };

  return (
    <div>
      <div>
        <div role="tablist" aria-label="Install method" className="grid grid-cols-2 gap-1 rounded-xl border border-border bg-card p-1 sm:inline-flex">
          {methods.map((m, i) => (
            <button
              key={m.id}
              ref={(el) => {
                tabRefs.current[i] = el;
              }}
              type="button"
              role="tab"
              id={`tab-${m.id}`}
              aria-selected={m.id === active}
              aria-controls={`panel-${m.id}`}
              tabIndex={m.id === active ? 0 : -1}
              onClick={() => setActive(m.id)}
              onKeyDown={(e) => onKeyDown(e, i)}
              className={`h-9 whitespace-nowrap rounded-lg px-3.5 text-sm font-medium transition-colors ${
                m.id === active ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-accent hover:text-foreground'
              }`}
            >
              {m.label}
            </button>
          ))}
        </div>
      </div>

      <div role="tabpanel" id={`panel-${method.id}`} aria-labelledby={`tab-${method.id}`} className="mt-8">
        <ol className="space-y-6">
          {method.steps.map((step, i) => (
            <li key={step.title} className="grid grid-cols-[1.75rem_minmax(0,1fr)] gap-x-3">
              <span className="mt-0.5 flex h-7 w-7 items-center justify-center rounded-full border border-border-strong text-[0.8125rem] font-semibold tabular-nums">
                {i + 1}
              </span>
              <div className="min-w-0">
                <p className="pt-0.5 font-medium">{step.title}</p>
                {step.text && <p className="mt-1 text-[0.9375rem] text-muted-foreground">{step.text}</p>}
                {step.command && (
                  <div className="mt-2.5 overflow-hidden rounded-xl bg-code text-code-foreground">
                    <div className="flex items-center justify-between border-b border-white/10 py-1 pr-1.5 pl-4">
                      <span className="font-mono text-xs text-code-foreground/60">shell</span>
                      <CopyButton text={step.command} />
                    </div>
                    <pre className="whitespace-pre-wrap px-4 py-3.5 font-mono text-[0.8125rem] leading-relaxed [overflow-wrap:anywhere] sm:text-sm">
                      <code>{step.command}</code>
                    </pre>
                  </div>
                )}
              </div>
            </li>
          ))}
        </ol>
        <p className="install-note mt-8 border-t border-border pt-5 text-[0.9375rem] leading-relaxed text-muted-foreground">
          {method.note}
        </p>
      </div>
    </div>
  );
}
