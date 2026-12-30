export const DEFAULT_TITLE = 'Photos';
const HTML: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };

/** Puts the site's title in index.html or the manifest, in place of {{title}}. */
export function withTitle(page: string, title: string | undefined, format: 'html' | 'json'): string {
  const text = title?.trim() || DEFAULT_TITLE;
  const escaped = format === 'html' ? text.replace(/[&<>"]/g, (c) => HTML[c]!) : JSON.stringify(text).slice(1, -1);
  return page.replaceAll('{{title}}', () => escaped);
}
