import '@testing-library/jest-dom/vitest';

import { cleanup, configure } from '@testing-library/react';
import { afterEach } from 'vitest';

// A findBy or waitFor looks for up to 5 s, not Testing Library's default 1 s. CI's runners are several times slower
// than a laptop, and a wizard's confirm button shows only after the page is read twice: the same tree passed on one
// run and missed the button within a second on the next. A wait that finds what it looks for returns at once.
configure({ asyncUtilTimeout: 5_000 });

// Testing Library only auto-cleans when vitest globals are on; they are not.
afterEach(cleanup);

// The auth provider remembers in localStorage that this browser was signed in,
// so a reload can say the session ended. One test's sign-in must not become the
// next test's ended session.
afterEach(() => localStorage.clear());

// jsdom has no matchMedia, and MUI's responsive helpers call it on mount.
// Reporting "no match" puts every component in its widest layout, which is
// the one the console is designed for.
if (typeof window !== 'undefined' && !window.matchMedia) {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
}
