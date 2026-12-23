/** Explorer's right-click entries: the installer script, the file types it covers and the options it passes. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SOURCE_EXT } from '../src/lib/sources';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const script = read('src-tauri/windows/explorer.nsh');
const entries = [...script.matchAll(/!insertmacro \$\{DO\} "(\w+)" "([\w.]+)" "([^"]+)" "(--\w+)"/g)].map(([, ext, key, label, option]) => ({ ext, key, label, option }));

describe('Explorer entries', () => {
  it('covers exactly the images and Office files Folio converts', () => {
    const convert = entries.filter((e) => e.option === '--convert');
    expect(convert.map((e) => e.ext).sort()).toEqual([...SOURCE_EXT.image, ...SOURCE_EXT.office].sort());
    expect(new Set(convert.map((e) => e.label))).toEqual(new Set(['Convert to PDF with Folio']));
  });

  it('offers combining and reducing for PDFs', () => {
    expect(entries.filter((e) => e.ext === 'pdf').map((e) => [e.label, e.option])).toEqual([
      ['Combine in Folio', '--combine'],
      ['Reduce size with Folio', '--reduce'],
    ]);
  });

  it('writes only to the current user, and removes what it adds', () => {
    const lines = script.split(/\r?\n/).filter((l) => /^\s*(WriteReg|DeleteReg)/.test(l));
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(l).toMatch(/ HKCU "\$\{FOLIO_ENTRIES\}\\\.\$\{EXT\}/);
    expect(script).toMatch(/NSIS_HOOK_POSTINSTALL\s+!insertmacro FOLIO_EACH_ENTRY FOLIO_ADD_ENTRY/);
    expect(script).toMatch(/NSIS_HOOK_POSTUNINSTALL\s+!insertmacro FOLIO_EACH_ENTRY FOLIO_REMOVE_ENTRY/);
  });

  it('is in the installer, with options the app reads', () => {
    expect(JSON.parse(read('src-tauri/tauri.conf.json')).bundle.windows.nsis.installerHooks).toBe('windows/explorer.nsh');
    const app = read('src-tauri/src/lib.rs');
    for (const option of new Set(entries.map((e) => e.option))) expect(app).toContain(`"${option}" => Some("${option.slice(2)}")`);
  });
});
