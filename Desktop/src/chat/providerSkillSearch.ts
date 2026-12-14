// Adapted from T3 Code v0.1.16, providerSkillSearch.ts (MIT).
// HiveVibe Code's agent worker publishes the short description with a fallback to the full one.
import { scoreQueryMatch } from "../ui/searchRanking";

function providerSkillSearchText(value?: string) {
  return value?.toLowerCase().normalize("NFC") ?? "";
}

export function scoreProviderSkill(skill: { name: string; displayName?: string; description?: string; scope?: string }, rawQuery: string): number | null {
  const query = providerSkillSearchText(rawQuery);
  const normalizedName = providerSkillSearchText(skill.name);
  const normalizedLabel = providerSkillSearchText(skill.displayName || skill.name);
  const normalizedDescription = providerSkillSearchText(skill.description);
  const normalizedScope = providerSkillSearchText(skill.scope);

  const scores = [
    scoreQueryMatch({
      value: normalizedName,
      query,
      exactBase: 0,
      prefixBase: 2,
      boundaryBase: 4,
      includesBase: 6,
      fuzzyBase: 100,
      boundaryMarkers: ["-", "_", "/"],
    }),
    scoreQueryMatch({
      value: normalizedLabel,
      query,
      exactBase: 1,
      prefixBase: 3,
      boundaryBase: 5,
      includesBase: 7,
      fuzzyBase: 110,
    }),
    scoreQueryMatch({
      value: normalizedDescription,
      query,
      exactBase: 20,
      prefixBase: 22,
      boundaryBase: 24,
      includesBase: 26,
    }),
    scoreQueryMatch({
      value: normalizedScope,
      query,
      exactBase: 40,
      prefixBase: 42,
      includesBase: 44,
    }),
  ].filter((score): score is number => score !== null);

  if (scores.length === 0) {
    return null;
  }

  return Math.min(...scores);
}
