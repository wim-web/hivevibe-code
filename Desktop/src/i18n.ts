let japanese = typeof navigator !== "undefined" && navigator.language.startsWith("ja");

export function setLanguage(language: string) {
  japanese = language.startsWith("ja");
}

export function t(english: string, ja: string): string {
  return japanese ? ja : english;
}
