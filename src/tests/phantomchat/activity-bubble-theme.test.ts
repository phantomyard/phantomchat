import {describe, expect, it} from 'vitest';
import * as sass from 'sass';

/**
 * The activity bubble is white on Fun and Relaxed DAY only (no data-ui-theme
 * attribute, no .night). Night and every other theme keep the blue tint.
 */
describe('activity bubble theme colours', () => {
  const css = sass.compile('src/scss/style.scss', {
    loadPaths: ['src/scss', 'node_modules'],
    quietDeps: true,
    logger: sass.Logger.silent
  }).css;

  it('is white on Fun and Relaxed day', () => {
    const rule = css.match(/html:not\(\[data-ui-theme\]\):not\(\.night\) \.phantom-activity \{([^}]*)\}/);
    expect(rule).not.toBeNull();
    expect(rule![1]).toMatch(/background:\s*#fff/);
  });

  it('leaves night and other themes on the tint', () => {
    expect(css).toMatch(/\.phantom-activity \{[^}]*background: color-mix\(in srgb, var\(--primary-color\) 8%/);
    const white = [...css.matchAll(/([^{}]*\.phantom-activity) \{([^}]*)\}/g)]
    .filter((m) => /background:\s*#fff/.test(m[2]))
    .map((m) => m[1].trim());
    expect(white).toEqual(['html:not([data-ui-theme]):not(.night) .phantom-activity']);
  });
});
