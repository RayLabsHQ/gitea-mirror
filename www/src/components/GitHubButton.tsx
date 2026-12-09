import React, { useEffect, useState } from 'react';
import { Star } from 'lucide-react';
import { GithubIcon } from './icons/GithubIcon';

const REPO_URL = 'https://github.com/RayLabsHQ/gitea-mirror';

// label and starsLabel come in the page's language; {stars} is filled in here
export function GitHubButton({ lang, label, starsLabel }: { lang: string; label: string; starsLabel: string }) {
  // null while loading (the space for the count is held, so the header does not shift), false if GitHub did not answer
  const [stars, setStars] = useState<number | null | false>(null);

  useEffect(() => {
    let cancelled = false;
    fetch('https://api.github.com/repos/RayLabsHQ/gitea-mirror')
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (cancelled) return;
        setStars(data && typeof data.stargazers_count === 'number' ? data.stargazers_count : false);
      })
      .catch(() => {
        if (!cancelled) setStars(false);
      });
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
      aria-label={typeof stars === 'number' ? starsLabel.replace('{stars}', String(stars)) : label}
    >
      <GithubIcon className="h-4 w-4" />
      <span className="hidden sm:inline">GitHub</span>
      {stars !== false && (
        <span className="flex items-center gap-1 text-muted-foreground tabular-nums">
          <Star className="h-3.5 w-3.5" aria-hidden="true" />
          <span className={`min-w-[2.35rem] transition-opacity duration-300 ${stars === null ? 'opacity-0' : 'opacity-100'}`}>
            {typeof stars === 'number' ? stars.toLocaleString(lang === 'en' ? 'en-US' : lang) : '0,000'}
          </span>
        </span>
      )}
    </a>
  );
}
