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

function Command({ text }: { text: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<number | undefined>(undefined);
  const code = useRef<HTMLElement>(null);

  const copy = async () => {
    let next: 'copied' | 'failed' = 'copied';
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // clipboard access can be refused: select the command, so one key press copies it
      next = 'failed';
      const selection = window.getSelection();
      if (selection && code.current) {
        const range = document.createRange();
        range.selectNodeContents(code.current);
        selection.removeAllRanges();
        selection.addRange(range);
      }
    }
    setState(next);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setState('idle'), next === 'copied' ? 1600 : 6000);
  };

  const failed = "Couldn't copy it for you. The command is selected, press Ctrl+C or \u2318C.";

  return (
    <div className="mt-2.5">
      <div className="relative rounded-lg border border-border bg-code text-code-foreground">
        <pre className="whitespace-pre-wrap py-3 pr-12 pl-4 font-mono text-[0.8125rem] leading-relaxed [overflow-wrap:anywhere]">
          <code ref={code}>{text}</code>
        </pre>
        <div className="absolute top-1.5 right-1.5 flex items-center gap-1">
          <span
            aria-hidden="true"
            className={`rounded-md bg-code px-2 py-1 text-xs font-medium text-success transition-opacity duration-150 ${
              state === 'copied' ? 'opacity-100' : 'opacity-0'
            }`}
          >
            Copied
          </span>
          <button
            type="button"
            onClick={copy}
            className="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground [@media(pointer:coarse)]:h-10 [@media(pointer:coarse)]:w-10"
            aria-label="Copy command"
          >
            {state === 'copied' ? (
              <Check className="h-4 w-4 text-success" strokeWidth={2.5} aria-hidden="true" />
            ) : (
              <Copy className="h-4 w-4" aria-hidden="true" />
            )}
          </button>
        </div>
      </div>
      {state === 'failed' && (
        <p aria-hidden="true" className="mt-1.5 text-[0.8125rem] text-muted-foreground">
          {failed}
        </p>
      )}
      <span className="sr-only" aria-live="polite">
        {state === 'copied' ? 'Copied' : state === 'failed' ? failed : ''}
      </span>
    </div>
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
        <div role="tablist" aria-label="Install method" className="tabs flex-wrap max-sm:grid max-sm:w-full max-sm:grid-cols-2">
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
              aria-controls={m.id === active ? `panel-${m.id}` : undefined}
              tabIndex={m.id === active ? 0 : -1}
              onClick={() => setActive(m.id)}
              onKeyDown={(e) => onKeyDown(e, i)}
              className="tab max-sm:h-10"
            >
              {m.label}
            </button>
          ))}
        </div>
      </div>

      <div role="tabpanel" id={`panel-${method.id}`} aria-labelledby={`tab-${method.id}`} tabIndex={0} className="mt-7">
        <ol className="space-y-6">
          {method.steps.map((step, i) => (
            <li key={step.title} className="grid grid-cols-[1.75rem_minmax(0,1fr)] gap-x-3">
              <span className="mt-0.5 flex h-7 w-7 items-center justify-center rounded-full border border-border text-[0.8125rem] font-medium tabular-nums text-muted-foreground">
                {i + 1}
              </span>
              <div className="min-w-0">
                <p className="pt-0.5 font-medium">{step.title}</p>
                {step.text && <p className="mt-1 text-[0.9375rem] text-muted-foreground">{step.text}</p>}
                {step.command && <Command key={step.command} text={step.command} />}
              </div>
            </li>
          ))}
        </ol>
        <p className="install-note mt-7 border-t border-border pt-5 text-[0.9375rem] leading-relaxed text-muted-foreground">
          {method.note}
        </p>
      </div>
    </div>
  );
}
