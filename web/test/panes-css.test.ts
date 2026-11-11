/**
 * The settings panes' shared classes (.st-section, .st-acts, .seg and the
 * rest) live in src/styles/panes.css, which loads only where it's imported.
 * The first-run wizard showed the import form unstyled because ImportFlow
 * used them without it. Every component outside src/settings that uses one
 * imports the stylesheet itself.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const SRC = join(import.meta.dirname, '..', 'src');
const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));

const PANES = readFileSync(join(SRC, 'styles', 'panes.css'), 'utf8');
/** The class names panes.css defines on their own (`.field.st-focus` only qualifies .field). */
const CLASSES = new Set([...PANES.matchAll(/^\.([a-z][\w-]*)(?=[\s,:{])/gm)].map((m) => m[1]!));

function usesPaneClass(text: string): string | undefined {
  const tpl = text.slice(Math.max(0, text.indexOf('<template>')));
  for (const m of tpl.matchAll(/\sclass="([^"]*)"/g)) {
    const hit = m[1]!.split(/\s+/).find((c) => CLASSES.has(c));
    if (hit) return hit;
  }
  return undefined;
}

describe('panes.css', () => {
  it('defines the shared pane classes', () => {
    for (const c of ['st-section', 'st-acts', 'st-meta', 'st-note', 'seg']) expect(CLASSES.has(c), c).toBe(true);
  });

  it('is imported by every component outside Settings that uses its classes', () => {
    const missing: string[] = [];
    for (const file of walk(SRC).filter((f) => f.endsWith('.vue'))) {
      const rel = relative(SRC, file);
      if (rel.startsWith('settings/')) continue;
      const text = readFileSync(file, 'utf8');
      const hit = usesPaneClass(text);
      if (hit && !/import '[./]+\/?styles\/panes\.css';/.test(text)) missing.push(`${rel} (.${hit})`);
    }
    expect(missing, 'import "../styles/panes.css" in these').toEqual([]);
  });
});
