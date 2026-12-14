// Adapted from T3 Code v0.1.16, apps/web/src/appearanceFonts.ts (MIT).
let fontProbeContext: CanvasRenderingContext2D | null | undefined;
const MONOSPACE_PROBE_VARIANTS = ["normal 400", "normal 700", "italic 400", "italic 700"] as const;
const MONOSPACE_PROBE_GLYPHS = ["i", "M", "W", "0", "@", "#", ".", " "] as const;
const MONOSPACE_ADVANCE_TOLERANCE = 0.01;

function areFontAdvancesMonospace(advances: readonly number[]): boolean {
  const reference = advances[0];
  if (
    reference === undefined ||
    reference <= 0 ||
    advances.some((advance) => !Number.isFinite(advance) || advance <= 0)
  ) {
    return true;
  }
  return advances.every((advance) => Math.abs(advance - reference) < MONOSPACE_ADVANCE_TOLERANCE);
}

export function isMonospaceFamily(family: string): boolean {
  const families = JSON.stringify(family);
  try {
    if (fontProbeContext === undefined) {
      fontProbeContext = document.createElement("canvas").getContext("2d");
    }
    if (fontProbeContext === null) return true;
    const context = fontProbeContext;
    for (const variant of MONOSPACE_PROBE_VARIANTS) {
      context.font = `${variant} 32px ${families}, monospace`;
      const advances = MONOSPACE_PROBE_GLYPHS.map((glyph) => context.measureText(glyph).width);
      if (!areFontAdvancesMonospace(advances)) return false;
    }
    return true;
  } catch {
    return true;
  }
}

export async function queryInstalledFontFamilies() {
  const query = (window as Window & {
    queryLocalFonts?: () => Promise<ReadonlyArray<{ readonly family: string }>>;
  }).queryLocalFonts;
  if (query) {
    try {
      const fonts = await query.call(window);
      const families = [...new Set(fonts.map(font => font.family))]
        .filter(family => !family.startsWith(".") && family.length <= 150)
        .sort((a, b) => a.localeCompare(b));
      if (families.length) return { status: "granted", families } as const;
    } catch { /* Use the existing editable family field if enumeration is unavailable. */ }
  }
  return { status: "unavailable" } as const;
}
