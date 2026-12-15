import { createTheme, type PaletteMode, type Theme } from '@mui/material';

import type { AdminThemeName } from './themeNames';
import { THEME_TOKENS, type ThemeTokens } from './tokens';

declare module '@mui/material/styles' {
  interface TypographyVariants {
    /** The typeface for values read character by character. Read it through `monoFont`. */
    fontFamilyMono: string;
  }
  interface TypographyVariantsOptions {
    fontFamilyMono?: string;
  }
}

const HEADINGS = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] as const;

/** Every look is dark: the palette's mode, and the colour scheme the page declares to the browser. */
const MODE: PaletteMode = 'dark';

function headingTypography(tokens: ThemeTokens) {
  const weight = tokens.headingWeight === null ? {} : { fontWeight: tokens.headingWeight };
  return Object.fromEntries(HEADINGS.map((h) => [h, { fontFamily: tokens.fonts.heading, ...weight }]));
}

/** Turns one theme's tokens into the MUI theme the whole console reads. */
export function createAdminTheme(name: AdminThemeName): Theme {
  const tokens = THEME_TOKENS[name];
  const { colors, shades } = tokens;

  return createTheme({
    palette: {
      mode: MODE,
      background: { default: colors.background, paper: colors.surface },
      divider: colors.divider,
      text: { primary: colors.text, secondary: colors.textSecondary, disabled: colors.textDisabled },
      primary: {
        main: colors.primary,
        dark: colors.primaryHover,
        contrastText: colors.onPrimary,
        ...(shades ? { light: shades.primaryLight } : {}),
      },
      error: { main: colors.error, ...shades?.error },
      warning: { main: colors.warning, ...shades?.warning },
      success: { main: colors.success, ...shades?.success },
      info: { main: colors.info, ...shades?.info },
    },
    typography: {
      fontFamily: tokens.fonts.base,
      fontFamilyMono: tokens.fonts.mono,
      ...headingTypography(tokens),
      button: { textTransform: tokens.buttonCase },
    },
    shape: { borderRadius: tokens.radius },
    components: {
      // The page scrolls with no scrollbar of its own, so a browser that keeps
      // scrollbars in view draws none beside it. The wheel, the trackpad and the
      // keys still scroll it, and a frame that scrolls inside the page keeps its
      // own. `scrollbar-width` hides it, `::-webkit-scrollbar` in a browser that
      // does not read that.
      // The page declares the colour scheme it is drawn in, so the browser draws
      // its own controls for a dark page too: a date field's calendar icon reads
      // light on the dark field, and the calendar it opens is dark.
      MuiCssBaseline: {
        styleOverrides: {
          html: { colorScheme: MODE, scrollbarWidth: 'none', '&::-webkit-scrollbar': { display: 'none' } },
        },
      },
      MuiAppBar: {
        styleOverrides: {
          root: {
            '--AppBar-background': colors.bar,
            '--AppBar-color': colors.text,
            ...(tokens.flatSurfaces ? { backgroundImage: 'none' } : {}),
          },
        },
      },
      ...(tokens.flatSurfaces ? { MuiPaper: { styleOverrides: { root: { backgroundImage: 'none' } } } } : {}),
      // A chip centres its label's line box, and the looks' typefaces sit
      // unevenly in theirs, so the letters read off the middle. Trimming the box
      // to the capital letters centres them; a browser without `text-box` gets
      // a 1px nudge instead.
      MuiChip: {
        styleOverrides: {
          label: {
            lineHeight: 1,
            textBox: 'trim-both cap alphabetic',
            '@supports not (text-box: trim-both cap alphabetic)': { paddingTop: 1 },
          },
        },
      },
    },
  });
}

/** The theme's monospace typeface, for an `sx` prop: `sx={{ fontFamily: monoFont }}`. */
export function monoFont(theme: Theme): string {
  return theme.typography.fontFamilyMono;
}
