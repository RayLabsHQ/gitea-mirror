import React, { useEffect, useRef } from 'react';
import { Check, Languages } from 'lucide-react';

export interface LanguageOption {
  lang: string;
  name: string;
  href: string;
  current: boolean;
}

/**
 * A list of links to the page in each language, behind a button like the
 * theme toggle. It is a <details>, so it opens and the links work before the
 * page's script runs or without it; the script adds closing on Escape and on
 * a click elsewhere.
 */
export function LanguagePicker({ label, languages }: { label: string; languages: LanguageOption[] }) {
  const ref = useRef<HTMLDetailsElement>(null);

  useEffect(() => {
    const details = ref.current;
    if (!details) return;
    const close = (focus: boolean) => {
      if (!details.open) return;
      details.open = false;
      if (focus) details.querySelector('summary')?.focus();
    };
    const onPointer = (e: PointerEvent) => {
      if (!details.contains(e.target as Node)) close(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && details.open) {
        e.stopPropagation();
        close(true);
      }
    };
    const onFocus = (e: FocusEvent) => {
      if (!details.contains(e.target as Node)) close(false);
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('focusin', onFocus);
    details.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('focusin', onFocus);
      details.removeEventListener('keydown', onKey);
    };
  }, []);

  return (
    <details ref={ref} className="language-picker group relative">
      <summary
        aria-label={label}
        title={label}
        className="inline-flex h-10 w-10 cursor-pointer list-none items-center justify-center rounded-lg text-foreground transition-colors hover:bg-accent group-open:bg-accent [&::-webkit-details-marker]:hidden"
      >
        <Languages className="h-[1.15rem] w-[1.15rem]" aria-hidden="true" />
      </summary>
      <div className="panel absolute top-[calc(100%+0.375rem)] right-0 z-50 w-max min-w-[12.5rem] max-w-[calc(100vw-2rem)] p-1 shadow-md dark:shadow-none">
        <ul aria-label={label}>
          {languages.map((option) => (
            <li key={option.lang}>
              <a
                href={option.href}
                hrefLang={option.lang}
                lang={option.lang}
                aria-current={option.current ? 'page' : undefined}
                className="flex min-h-9 items-center justify-between gap-6 rounded-md px-2.5 text-sm text-foreground transition-colors hover:bg-accent focus-visible:bg-accent [@media(pointer:coarse)]:min-h-11"
              >
                {option.name}
                {option.current && <Check className="h-4 w-4 shrink-0" aria-hidden="true" />}
              </a>
            </li>
          ))}
        </ul>
      </div>
    </details>
  );
}
