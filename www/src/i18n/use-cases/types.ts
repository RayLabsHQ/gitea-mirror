export interface UseCaseTranslations {
  title: string;
  description: string;
  groups: Record<string, string>;
  cases: Record<string, { title: string; summary: string; painPoint: string; outcome: string; tags: string[] }>;
  text: Record<string, string>;
}
