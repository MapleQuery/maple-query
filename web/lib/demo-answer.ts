/**
 * One real MapleQuery answer, frozen for the marketing page so its
 * figures are true rather than invented. Asked 2026-12-16 against the
 * nightly copy of Proactive Disclosure - Grants and Contributions
 * (snapshot updated 2026-12-16). Values are committed agreement values,
 * in billions of dollars, for fiscal year 2025-26.
 */
export const DEMO_ANSWER = {
  question:
    "Which federal departments gave the most in grants and contributions last year?",
  sourceTitle: "Proactive Disclosure - Grants and Contributions",
  sourceUrl:
    "https://open.canada.ca/data/en/dataset/432527ab-7aac-45b5-81d6-7597107a7013/resource/1d15a62f-5656-49ad-8c88-f40ce689d831",
  updated: "2026-12-16",
  fiscalYear: "2025-26",
  total: 61.4,
  rows: [
    { name: "Indigenous Services Canada", value: 20.5 },
    { name: "Immigration, Refugees and Citizenship Canada", value: 11.5 },
    { name: "Global Affairs Canada", value: 4.0 },
    { name: "Crown-Indigenous Relations and Northern Affairs Canada", value: 3.8 },
    { name: "Innovation, Science and Economic Development Canada", value: 2.5 },
  ],
} as const;

export function billions(v: number): string {
  return `$${v.toFixed(1)}B`;
}
