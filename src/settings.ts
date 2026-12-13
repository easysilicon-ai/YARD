export type ThemeId = "dark" | "midnight" | "light";

export interface YardSettings {
  theme: ThemeId;
  customBg: string;
  editorFontSize: number;
  uiFontSize: number;
  editorFontFamily: string;
  wordWrap: boolean;
  sourceWaveValues: boolean;
  minimap: boolean;
  surferMenu: boolean;
  surferToolbar: boolean;
  surferOverview: boolean;
  surferStatusbar: boolean;
  traceDepth: number;
  traceControls: boolean;
}

export const SETTINGS_KEY = "yard:settings:v1";

export const DEFAULT_SETTINGS: YardSettings = {
  theme: "dark",
  customBg: "",
  editorFontSize: 13,
  uiFontSize: 12,
  editorFontFamily: "",
  wordWrap: false,
  sourceWaveValues: false,
  minimap: false,
  surferMenu: true,
  surferToolbar: true,
  surferOverview: true,
  surferStatusbar: true,
  traceDepth: 6,
  traceControls: true,
};

const clamp = (value: number, min: number, max: number, fallback: number) =>
  Number.isFinite(value)
    ? Math.min(max, Math.max(min, Math.round(value)))
    : fallback;

const VALID_THEMES = new Set<ThemeId>(["dark", "midnight", "light"]);
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

export function normalizeSettings(
  raw: Partial<YardSettings> | null | undefined,
): YardSettings {
  const src = raw ?? {};
  return {
    theme: VALID_THEMES.has(src.theme as ThemeId)
      ? (src.theme as ThemeId)
      : DEFAULT_SETTINGS.theme,
    customBg:
      typeof src.customBg === "string" && HEX_COLOR.test(src.customBg)
        ? src.customBg
        : "",
    editorFontSize: clamp(
      Number(src.editorFontSize),
      10,
      22,
      DEFAULT_SETTINGS.editorFontSize,
    ),
    uiFontSize: clamp(
      Number(src.uiFontSize),
      11,
      15,
      DEFAULT_SETTINGS.uiFontSize,
    ),
    editorFontFamily:
      typeof src.editorFontFamily === "string" ? src.editorFontFamily : "",
    wordWrap:
      typeof src.wordWrap === "boolean"
        ? src.wordWrap
        : DEFAULT_SETTINGS.wordWrap,
    sourceWaveValues:
      typeof src.sourceWaveValues === "boolean"
        ? src.sourceWaveValues
        : DEFAULT_SETTINGS.sourceWaveValues,
    minimap:
      typeof src.minimap === "boolean" ? src.minimap : DEFAULT_SETTINGS.minimap,
    surferMenu:
      typeof src.surferMenu === "boolean"
        ? src.surferMenu
        : DEFAULT_SETTINGS.surferMenu,
    surferToolbar:
      typeof src.surferToolbar === "boolean"
        ? src.surferToolbar
        : DEFAULT_SETTINGS.surferToolbar,
    surferOverview:
      typeof src.surferOverview === "boolean"
        ? src.surferOverview
        : DEFAULT_SETTINGS.surferOverview,
    surferStatusbar:
      typeof src.surferStatusbar === "boolean"
        ? src.surferStatusbar
        : DEFAULT_SETTINGS.surferStatusbar,
    traceDepth: clamp(
      Number(src.traceDepth),
      1,
      32,
      DEFAULT_SETTINGS.traceDepth,
    ),
    traceControls:
      typeof src.traceControls === "boolean"
        ? src.traceControls
        : DEFAULT_SETTINGS.traceControls,
  };
}

export function loadSettings(): YardSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    return normalizeSettings(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings: YardSettings): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Settings still apply in memory when persistent storage is unavailable.
  }
}

export function surferThemeFor(theme: ThemeId): string | null {
  if (theme === "light") return "light+";
  if (theme === "midnight") return "dark-high-contrast";
  return null;
}

export function defaultBgFor(theme: ThemeId): string {
  if (theme === "light") return "#f4f6f9";
  if (theme === "midnight") return "#080b0f";
  return "#11151c";
}

export function applyDocumentTheme(settings: YardSettings): void {
  const root = document.documentElement;
  root.dataset.theme = settings.theme;
  root.style.setProperty("--ui-font-size", `${settings.uiFontSize}px`);
  if (settings.customBg) {
    root.style.setProperty("--bg-custom", settings.customBg);
    root.dataset.customBg = "1";
  } else {
    root.style.removeProperty("--bg-custom");
    delete root.dataset.customBg;
  }
}
