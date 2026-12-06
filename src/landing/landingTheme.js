import useThemeStore from '../stores/themeStore';

export const BRAND = '#cc8500';
export const BRAND_DARK = '#8a5a00';
export const INK = '#0d0d0f';

/**
 * Shared landing theme variables: the `--lp-*` custom properties consumed by
 * the hero, the Features page, the Faerie syntax guide page, and the FAQ page.
 * Extracted from LandingPage so every landing view agrees on the light/dark
 * palette without duplicating the color tables.
 */
export function useLandingThemeVars() {
  const isDark = useThemeStore((s) => s.mode) === 'dark';

  const palette = isDark
    ? {
        ink: '#f4f4f5',
        body: '#c8c8cc',
        muted: '#9a9aa2',
        border: 'rgba(255, 255, 255, 0.16)',
        hoverBg: 'rgba(255, 255, 255, 0.06)',
        eyebrowText: '#ffb733',
        textShadow: '0 1px 2px rgba(0, 0, 0, 0.6)',
      }
    : {
        ink: INK,
        body: '#4a4a52',
        muted: '#6b6b75',
        border: 'rgba(13, 13, 15, 0.14)',
        hoverBg: 'rgba(13, 13, 15, 0.04)',
        eyebrowText: BRAND_DARK,
        textShadow: '0 1px 2px rgba(255, 255, 255, 0.7)',
      };

  return {
    '--lp-ink': palette.ink,
    '--lp-body': palette.body,
    '--lp-muted': palette.muted,
    '--lp-border': palette.border,
    '--lp-hover-bg': palette.hoverBg,
    '--lp-eyebrow-text': palette.eyebrowText,
    '--lp-brand': BRAND,
    '--lp-brand-dark': BRAND_DARK,
    '--lp-text-shadow': palette.textShadow,
  };
}
