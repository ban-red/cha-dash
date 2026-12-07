/**
 * The eight built-in themes (design/tokens/themes/*.yaml) and their layout
 * defaults. Picking a theme sets `data-theme` on <html> plus the theme's
 * surface, density and Briefing style (tokens README, decision 12). The
 * choice, text size and board density are remembered per browser.
 * `public/boot.js` applies them before first paint, so keep its defaults in step.
 */
import { ref } from 'vue';

export type ThemeId = 'instrument-dark' | 'instrument-light' | 'oled' | 'night' | 'high-contrast' | 'paper' | 'neon' | 'neon-tokyo';
export type TextSize = 'default' | 'large' | 'larger';
export type BoardDensity = 'comfortable' | 'compact';

export interface ThemeInfo {
  id: ThemeId;
  name: string;
  note: string;
  surface: 'card' | 'ruled' | 'flat';
  density: BoardDensity;
  briefing: 'sentence' | 'headline';
}

export const THEMES: readonly ThemeInfo[] = [
  { id: 'instrument-dark', name: 'Instrument Dark', note: 'Warm graphite. The default', surface: 'card', density: 'comfortable', briefing: 'sentence' },
  { id: 'instrument-light', name: 'Instrument Light', note: 'Warm page, white cards', surface: 'card', density: 'comfortable', briefing: 'sentence' },
  { id: 'oled', name: 'OLED', note: 'True black for kiosks', surface: 'card', density: 'comfortable', briefing: 'sentence' },
  { id: 'night', name: 'Night', note: 'Red on black, for walls', surface: 'card', density: 'comfortable', briefing: 'sentence' },
  { id: 'high-contrast', name: 'High Contrast', note: 'Firm rules, brightest text', surface: 'card', density: 'comfortable', briefing: 'sentence' },
  { id: 'paper', name: 'Paper', note: 'Newsprint and headlines', surface: 'ruled', density: 'comfortable', briefing: 'headline' },
  { id: 'neon', name: 'Neon', note: 'Signal yellow on blue-black', surface: 'card', density: 'comfortable', briefing: 'sentence' },
  { id: 'neon-tokyo', name: 'Neon Tokyo', note: 'Hot pink on indigo', surface: 'card', density: 'comfortable', briefing: 'sentence' },
];

export const DEFAULT_THEME: ThemeId = 'instrument-dark';
export const STORAGE_KEY = 'chadash.theme';
const TEXT_SIZE_KEY = 'chadash.text-size';
const DENSITY_KEY = 'chadash.density';

export const isThemeId = (v: unknown): v is ThemeId => THEMES.some((t) => t.id === v);

function readPreference(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function storePreference(key: string, value: string): void {
  try {
    globalThis.localStorage?.setItem(key, value);
  } catch {
    /* private mode or blocked storage: the choice lasts for this page only */
  }
}

/** The remembered theme, or the default. Storage can be missing or blocked. */
export function readStoredTheme(): ThemeId {
  const value = readPreference(STORAGE_KEY);
  return isThemeId(value) ? value : DEFAULT_THEME;
}

export const currentTheme = ref<ThemeId>(DEFAULT_THEME);
export const textSize = ref<TextSize>('default');
export const boardDensity = ref<BoardDensity>('comfortable');
let preferredDensity: BoardDensity | undefined;

export function applyTheme(id: ThemeId, root: HTMLElement = document.documentElement): void {
  const t = THEMES.find((x) => x.id === id) ?? THEMES[0]!;
  root.dataset['theme'] = t.id;
  root.dataset['surface'] = t.surface;
  boardDensity.value = preferredDensity ?? t.density;
  root.dataset['density'] = boardDensity.value;
  root.dataset['briefing'] = t.briefing;
  currentTheme.value = t.id;
  // theme-color follows the page background (any CSS colour works there).
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta && typeof getComputedStyle === 'function') {
    const bg = getComputedStyle(root).getPropertyValue('--bg').trim();
    if (bg) meta.setAttribute('content', bg);
  }
}

export function setTheme(id: ThemeId): void {
  applyTheme(id);
  storePreference(STORAGE_KEY, id);
}

export function setTextSize(size: TextSize): void {
  textSize.value = size;
  document.documentElement.dataset['textSize'] = size;
  storePreference(TEXT_SIZE_KEY, size);
}

export function setBoardDensity(density: BoardDensity): void {
  preferredDensity = density;
  boardDensity.value = density;
  document.documentElement.dataset['density'] = density;
  storePreference(DENSITY_KEY, density);
}

export function loadAppearance(): void {
  const size = readPreference(TEXT_SIZE_KEY);
  textSize.value = size === 'large' || size === 'larger' ? size : 'default';
  document.documentElement.dataset['textSize'] = textSize.value;
  const density = readPreference(DENSITY_KEY);
  preferredDensity = density === 'comfortable' || density === 'compact' ? density : undefined;
  applyTheme(readStoredTheme());
}
