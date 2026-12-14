// T3 Code v0.1.16 projectIdentity.ts and projectIconColors.ts (MIT).
// Automatic project tiles use the monogram palette.
// Saved overrides are limited separately by settings/contract.ts.
const projectColors = [
  {value: "gray", text: "text-gray-600 dark:text-gray-400", swatch: "bg-gray-500"},
  {value: "red", text: "text-red-600 dark:text-red-400", swatch: "bg-red-500"},
  {value: "orange", text: "text-orange-600 dark:text-orange-400", swatch: "bg-orange-500"},
  {value: "amber", text: "text-amber-600 dark:text-amber-400", swatch: "bg-amber-500"},
  {value: "yellow", text: "text-yellow-600 dark:text-yellow-400", swatch: "bg-yellow-500"},
  {value: "lime", text: "text-lime-600 dark:text-lime-400", swatch: "bg-lime-500"},
  {value: "green", text: "text-green-600 dark:text-green-400", swatch: "bg-green-500"},
  {value: "emerald", text: "text-emerald-600 dark:text-emerald-400", swatch: "bg-emerald-500"},
  {value: "teal", text: "text-teal-600 dark:text-teal-400", swatch: "bg-teal-500"},
  {value: "cyan", text: "text-cyan-600 dark:text-cyan-400", swatch: "bg-cyan-500"},
  {value: "sky", text: "text-sky-600 dark:text-sky-400", swatch: "bg-sky-500"},
  {value: "blue", text: "text-blue-600 dark:text-blue-400", swatch: "bg-blue-500"},
  {value: "indigo", text: "text-indigo-600 dark:text-indigo-400", swatch: "bg-indigo-500"},
  {value: "violet", text: "text-violet-600 dark:text-violet-400", swatch: "bg-violet-500"},
  {value: "purple", text: "text-purple-600 dark:text-purple-400", swatch: "bg-purple-500"},
  {value: "fuchsia", text: "text-fuchsia-600 dark:text-fuchsia-400", swatch: "bg-fuchsia-500"},
  {value: "pink", text: "text-pink-600 dark:text-pink-400", swatch: "bg-pink-500"},
  {value: "rose", text: "text-rose-600 dark:text-rose-400", swatch: "bg-rose-500"},
] as const;

export function projectColor(name: string) {
  const seed = name.normalize("NFKC").trim().toLocaleLowerCase("en-US") || "project";
  let index = 0;
  for (const glyph of seed) index = (index * 31 + (glyph.codePointAt(0) ?? 0)) % projectColors.length;
  return projectColors[index]!;
}

export function projectTint(color: string) {
  return projectColors.find(choice => choice.value === color) ?? projectColors[0];
}
