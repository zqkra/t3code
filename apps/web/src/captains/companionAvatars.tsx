import { CAPTAIN_PAINT_COUNT, type CaptainAppearance } from "./captainTypes";

export const CAPTAIN_COMPANION_NAMES = [
  "Orbit",
  "Relay",
  "Prism",
  "Tempo",
  "Index",
  "Delta",
  "Echo",
  "Vector",
] as const;

// Preserve the first eight indices for profiles saved before explicit colors.
export const CAPTAIN_PAINTS = [
  "#ac9cf5",
  "#79cabb",
  "#ed966f",
  "#83b8ea",
  "#e6ba70",
  "#ea96b0",
  "#e4e6eb",
  "#95979e",
  "#f5b8b3",
  "#fac39b",
  "#f2d784",
  "#bfd982",
  "#9ae0c9",
  "#99dbe9",
  "#abbafa",
  "#d8a4ed",
  "#e85857",
  "#eb7c38",
  "#c18b32",
  "#88bc60",
  "#499760",
  "#299b91",
  "#507be3",
  "#8463dc",
  "#cc5489",
  "#ed7296",
] as const;

export const CAPTAIN_PAINT_NAMES = [
  "Lilac",
  "Jade",
  "Clay",
  "Blue",
  "Amber",
  "Rose",
  "Porcelain",
  "Graphite",
  "Blush",
  "Apricot",
  "Butter",
  "Pear",
  "Seafoam",
  "Glacier",
  "Periwinkle",
  "Orchid",
  "Poppy",
  "Tangerine",
  "Ochre",
  "Pistachio",
  "Fern",
  "Lagoon",
  "Cobalt",
  "Iris",
  "Berry",
  "Peony",
] as const;

export type CaptainCompanionName = (typeof CAPTAIN_COMPANION_NAMES)[number];
export type CaptainPaintName = (typeof CAPTAIN_PAINT_NAMES)[number];
export type CompanionAvatarStatus = "idle" | "working" | "attention" | "done" | "failed";

export interface CompanionAvatarProps {
  readonly face: number;
  readonly appearance?: Partial<CaptainAppearance> | null;
  readonly size?: number;
  readonly status?: CompanionAvatarStatus;
  readonly className?: string;
}

function clampIndex(value: unknown, fallback: number, count: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return ((Math.trunc(value) % count) + count) % count;
}

export function resolveCaptainColor(
  appearance: Partial<CaptainAppearance> | null | undefined,
  face = 0,
): string {
  const color = appearance?.color;
  if (color && /^#[0-9a-f]{6}$/i.test(color)) return color.toLowerCase();
  const count = CAPTAIN_PAINTS.length;
  return (
    CAPTAIN_PAINTS[clampIndex(appearance?.paint, clampIndex(face, 0, count), count)] ??
    CAPTAIN_PAINTS[0]
  );
}

export function pickRandomCaptainColor(usedColors: Iterable<string>): string {
  const used = new Set(Array.from(usedColors, (color) => color.toLowerCase()));
  const available = CAPTAIN_PAINTS.filter((color) => !used.has(color));
  const swatch = available[Math.floor(Math.random() * available.length)];
  if (swatch) return swatch;
  // Keep additional colors in the same mid-light range as the swatches.
  const range = 120;
  const combinations = range ** 3;
  const start = Math.floor(Math.random() * combinations);
  for (let offset = 0; offset <= Math.min(used.size, combinations - 1); offset++) {
    const index = (start + offset) % combinations;
    const color =
      "#" +
      [1, range, range ** 2]
        .map((step) => (118 + (Math.floor(index / step) % range)).toString(16))
        .join("");
    if (!used.has(color)) return color;
  }
  return CAPTAIN_PAINTS[0];
}

export function randomCaptainAppearance(
  appearance: CaptainAppearance,
  profiles: readonly { appearance: CaptainAppearance; face: number }[],
): CaptainAppearance {
  const color = pickRandomCaptainColor(
    profiles.map((profile) => resolveCaptainColor(profile.appearance, profile.face)),
  );
  const paint = CAPTAIN_PAINTS.findIndex((value) => value === color);
  return {
    ...appearance,
    color,
    paint: paint < 0 ? appearance.paint : paint % CAPTAIN_PAINT_COUNT,
  };
}

export function CompanionAvatar({
  face,
  appearance,
  size = 20,
  status = "idle",
  className,
}: CompanionAvatarProps) {
  return (
    <svg
      data-captains=""
      aria-hidden="true"
      className={["companion-avatar", className].filter(Boolean).join(" ")}
      data-status={status}
      width={size}
      height={size}
      viewBox="0 0 24 24"
    >
      <rect width="24" height="24" rx="2.6" fill={resolveCaptainColor(appearance, face)} />
    </svg>
  );
}
