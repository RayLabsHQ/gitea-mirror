export interface UseCaseTranslations {
  title: string;
  description: string;
  groups: Record<string, string>; // English group title from use-cases/index.mdx -> translated
  cases: Record<string, { title: string; summary: string; painPoint: string; outcome: string; tags: string[] }>; // by slug, the fields of src/lib/use-cases.ts
  text: Record<string, string>; // other visible text of use-cases/index.mdx, English sentence -> translated
}
