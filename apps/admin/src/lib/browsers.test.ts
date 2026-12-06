import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { getSupportedBrowsers } = require('next/dist/build/get-supported-browsers') as {
  getSupportedBrowsers: (dir: string, isDevelopment: boolean) => string[];
};

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const apps = ['admin', 'site'].map((app) => join(repoRoot, 'apps', app));

/** Supported browsers (ADR-0079): what Next.js compiles both apps for. */
describe('supported browsers', () => {
  for (const dir of apps) {
    const browsers = getSupportedBrowsers(dir, false);
    const versions = (name: string) =>
      browsers.filter((b) => b.startsWith(`${name} `)).map((b) => b.slice(name.length + 1));

    it(`${dir.split('/').at(-1)}: is built from the shared list, not Next's default`, () => {
      expect(browsers).not.toEqual(['chrome 111', 'edge 111', 'firefox 111', 'safari 16.4']);
      expect(versions('chrome')).toHaveLength(2);
      expect(versions('edge')).toHaveLength(2);
      expect(versions('firefox')).toHaveLength(2);
      expect(versions('and_chr').length).toBeGreaterThanOrEqual(1);
    });

    it(`${dir.split('/').at(-1)}: covers Safari on iOS from 16.4, and nothing older`, () => {
      const ios = versions('ios_saf');
      expect(ios).toContain('16.4');
      expect(ios).not.toContain('16.3');
      expect(ios).not.toContain('15.6-15.8');
      expect(browsers.some((b) => /^(ie|op_mini|android|samsung|opera) /.test(b))).toBe(false);
    });
  }
});
