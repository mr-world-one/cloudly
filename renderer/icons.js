// ASCII-safe inline SVG icons (no external fonts). These render reliably and avoid mojibake.
// Usage: iconSvg('file' | 'folder' | 'disk')

export function iconSvg(kind) {
    const common = 'width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg"';

    if (kind === 'folder') {
        return `
<svg ${common} aria-hidden="true" focusable="false">
  <path d="M1.5 4.5A2 2 0 0 1 3.5 2.5H6.1c.4 0 .7.1 1 .3l1 .7h4.4A2 2 0 0 1 15.5 5.5v6A2 2 0 0 1 13.5 13.5h-10a2 2 0 0 1-2-2v-7Z" stroke="currentColor" stroke-width="1.2" />
  <path d="M1.5 6.0h14" stroke="currentColor" stroke-width="1.2" />
</svg>`;
    }

    if (kind === 'disk') {
        return `
<svg ${common} aria-hidden="true" focusable="false">
  <rect x="2.2" y="1.8" width="11.6" height="12.4" rx="1.8" stroke="currentColor" stroke-width="1.2" />
  <circle cx="8" cy="10.3" r="1.3" stroke="currentColor" stroke-width="1.2" />
  <path d="M4 4.2h8" stroke="currentColor" stroke-width="1.2" />
</svg>`;
    }

    // file
    return `
<svg ${common} aria-hidden="true" focusable="false">
  <path d="M4 1.7h5.3l2.7 2.7V14.3H4V1.7Z" stroke="currentColor" stroke-width="1.2" />
  <path d="M9.3 1.7v2.7H12" stroke="currentColor" stroke-width="1.2" />
  <path d="M5.3 7h5.4M5.3 9.5h5.4M5.3 12h4" stroke="currentColor" stroke-width="1.1" />
</svg>`;
}
