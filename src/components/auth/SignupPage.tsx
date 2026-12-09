import { SignupForm } from './SignupForm';
import Providers from '@/components/layout/Providers';
import { I18nProvider } from '@/i18n/I18nProvider';
import { LanguageSelect } from '@/i18n/LanguageSelect';
import type { Locale } from '@/i18n/config';
import type { Messages } from '@/i18n/messages';

export function SignupPage({ locale, messages }: { locale: Locale; messages: Messages }) {
  return (
    <I18nProvider locale={locale} messages={messages}>
      <Providers>
        <div className="flex w-full max-w-md flex-col items-center gap-3">
          <SignupForm />
          <LanguageSelect />
        </div>
      </Providers>
    </I18nProvider>
  );
}