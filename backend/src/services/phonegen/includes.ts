/**
 * Edits to /etc/asterisk/res_digium_phone.conf, which holds one `#include` line per Digium phone
 * profile. Pure text functions; the writer reads and writes the file.
 */

import { PHONEPROV_DIR } from './util';

/** Add `#include <profile>` unless an identical line is already there. */
export function addInclude(text: string, profilePath: string): string {
  const line = `#include ${profilePath}`;
  if (text.split('\n').some((l) => l.trimEnd() === line)) return text;
  const sep = text === '' || text.endsWith('\n') ? '' : '\n';
  return `${text}${sep}${line}\n`;
}

/** Remove every include line for phone_<ext>.cfg. Returns the text unchanged when there is none. */
export function dropInclude(text: string, ext: string): string {
  const re = new RegExp(`phone_${ext.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}\\.cfg\\s*$`, 'i');
  const lines = text.split('\n');
  // A file that ends with a newline splits into a final empty string; keep that out of the count.
  const body = lines[lines.length - 1] === '' ? lines.slice(0, -1) : lines;
  const kept = body.filter((l) => !re.test(l));
  return kept.length === body.length ? text : `${kept.join('\n')}\n`;
}

/** The profile path for an extension. */
export function profilePath(ext: string): string {
  return `${PHONEPROV_DIR}/phone_${ext}.cfg`;
}
