import React, { useEffect, useState } from 'react';
import { Star } from 'lucide-react';
import { GithubIcon } from './icons/GithubIcon';

const REPO_URL = 'https://github.com/RayLabsHQ/gitea-mirror';

export function GitHubButton() {
  const [stars, setStars] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch('https://api.github.com/repos/RayLabsHQ/gitea-mirror')
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!cancelled && data && typeof data.stargazers_count === 'number') {
          setStars(data.stargazers_count);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <a
      href={REPO_URL}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex h-9 items-center gap-2 rounded-md border border-border px-3 text-sm font-medium text-foreground shadow-[var(--shadow-card)] transition-colors hover:bg-accent dark:border-input dark:bg-white/[0.045]"
      aria-label={stars === null ? 'Gitea Mirror on GitHub' : `Gitea Mirror on GitHub, ${stars} stars`}
    >
      <GithubIcon className="h-4 w-4" />
      <span className="hidden sm:inline">GitHub</span>
      {stars !== null && (
        <span className="flex items-center gap-1 text-muted-foreground tabular-nums">
          <Star className="h-3.5 w-3.5" aria-hidden="true" />
          {stars.toLocaleString('en-US')}
        </span>
      )}
    </a>
  );
}
