/** Small helpers shared by the generators. Each reproduces what the PHP did, quirks included. */

import type { GenResult, PhoneLine } from './types';

/** `"Name" <number>` split the way PhoneManager did (greedy, so `"A" <b> <c>` gives name A, number `b> <c`). */
export function parseCallerId(callerid: string): { name: string; num: string } {
  const m = /"(.+)" <(.+)>/i.exec(callerid ?? '');
  return { name: m?.[1] ?? '', num: m?.[2] ?? '' };
}

/**
 * One entry per line number, in the order each number first appears. PhoneManager kept the phone's
 * lines in a PHP array keyed by line number, so a repeated number replaced the earlier row.
 */
export function distinctLines(lines: PhoneLine[]): PhoneLine[] {
  const byLine = new Map<number, PhoneLine>();
  for (const l of lines) byLine.set(l.line, l);
  return [...byLine.values()];
}

/** The line that names the phone's files: line 1, or the first line when there is no line 1. */
export function primaryLine(lines: PhoneLine[]): PhoneLine | undefined {
  return lines.find((l) => l.line === 1) ?? lines[0];
}

/** Case-insensitive "contains", PHP's `preg_match("/word/i", $s)` for a plain word. */
export function has(feature: string, word: string): boolean {
  return feature.toLowerCase().includes(word);
}

/**
 * A number printed the way PHP prints a float: up to 14 significant digits, no exponent for the
 * values used here, so `5.3 * 3600` is 19080 and not 19080.000000000002.
 */
export function phpNumber(n: number): string {
  return String(Number(n.toPrecision(14)));
}

export function emptyResult(): GenResult {
  return { files: [], includeAdd: [], dropProfiles: [], warnings: [] };
}

export const PHONEPROV_DIR = '/var/lib/asterisk/phoneprov';
export const DIGIUM_PHONES_DIR = '/var/lib/asterisk/digium_phones';
export const DIGIUM_ASSET_DIR = '/var/www/html/digium_phone_files';
export const TFTP_DIR = '/tftpboot';
export const POLYCOM_DIR = '/home/polycom';
