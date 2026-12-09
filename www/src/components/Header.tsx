import React, { useEffect, useState } from 'react';
import { Menu, X } from 'lucide-react';
import { ThemeToggle } from './ThemeToggle';
import { GitHubButton } from './GitHubButton';
import { LanguagePicker, type LanguageOption } from './LanguagePicker';
import type { SiteText } from '../i18n/site/en';

// Rendered through SiteHeader.astro, which works out the language, the links and the texts.
interface Props {
  lang: string;
  home: string;
  nav: { href: string; label: string }[];
  install: string;
  text: SiteText['header'];
  languages: LanguageOption[];
}

export function Header({ lang, home, nav: navLinks, install, text, languages }: Props) {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const onResize = () => {
      if (window.innerWidth >= 1024) setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onResize);
    };
  }, [open]);

  return (
    <header className="sticky top-0 z-40 border-b border-border bg-background">
      <div className="site-container flex h-16 items-center justify-between gap-4">
        <div className="flex min-w-0 items-center gap-8">
          <a href={home} className="flex shrink-0 items-center gap-2.5" aria-label={text.home}>
            <img src="/assets/logo.png" alt="" width="34" height="27" className="h-[27px] w-[34px]" />
            <span className="text-[1.0625rem] font-semibold tracking-[-0.015em]">Gitea Mirror</span>
          </a>
          <nav className="hidden items-center gap-6 lg:flex" aria-label={text.mainNav}>
            {navLinks.map((link) => (
              <a
                key={link.href}
                href={link.href}
                className="whitespace-nowrap text-sm text-muted-foreground transition-colors hover:text-foreground"
              >
                {link.label}
              </a>
            ))}
          </nav>
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2">
          <div className="hidden sm:block">
            <GitHubButton lang={lang} label={text.github} starsLabel={text.githubStars} />
          </div>
          <LanguagePicker label={text.language} languages={languages} />
          <ThemeToggle lightLabel={text.lightMode} darkLabel={text.darkMode} />
          <button
            type="button"
            className="inline-flex h-10 w-10 items-center justify-center rounded-lg text-foreground hover:bg-accent lg:hidden"
            aria-expanded={open}
            aria-controls="mobile-menu"
            aria-label={open ? text.closeMenu : text.openMenu}
            onClick={() => setOpen((v) => !v)}
          >
            {open ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
          </button>
        </div>
      </div>

      {open && (
        <div id="mobile-menu" className="border-t border-border bg-background lg:hidden">
          <nav className="site-container flex flex-col py-2" aria-label={text.mainNav}>
            {navLinks.map((link) => (
              <a
                key={link.href}
                href={link.href}
                onClick={() => setOpen(false)}
                className="flex min-h-12 items-center border-b border-border text-base"
              >
                {link.label}
              </a>
            ))}
            <a
              href="https://github.com/RayLabsHQ/gitea-mirror"
              target="_blank"
              rel="noopener noreferrer"
              className="flex min-h-12 items-center border-b border-border text-base sm:hidden"
            >
              GitHub
            </a>
            <a href={install} onClick={() => setOpen(false)} className="btn btn-primary my-3">
              {text.installWithDocker}
            </a>
          </nav>
        </div>
      )}
    </header>
  );
}
