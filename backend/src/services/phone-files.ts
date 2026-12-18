/**
 * Keeping a phone's provisioning files in step with the database: rebuild them after a phone,
 * association or extension changes, and remove them when a phone or extension is deleted.
 * The files themselves come from the generators in phonegen/.
 *
 * Only a MAC address that has passed the strict format check below is ever used to build a path.
 */

import * as fs from 'fs';
import * as path from 'path';
import { generatePhoneFiles } from './phonegen/service';
import { dropProfile } from './phonegen/writer';

/** The MAC PhoneManager stores for an extension with no phone. */
export const NO_MAC = 'XX:XX:XX:XX:XX:XX';

const MAC_RE = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/;

export interface PhoneFilesResult {
  /** false when nothing was attempted or the write failed; the database change itself stands. */
  ok: boolean;
  /** True when there was no phone to rebuild (no MAC), so nothing ran. */
  skipped: boolean;
  message: string;
}

/** Lower-case, colon-separated MAC, or null when `mac` is not one. */
export function normalizeMac(mac: unknown): string | null {
  if (typeof mac !== 'string') return null;
  const m = mac.trim().toLowerCase();
  return MAC_RE.test(m) ? m : null;
}

/**
 * Rebuild the provisioning files for one phone. Never throws: the caller reports the message.
 * `opts.assocOnly` is accepted for the callers that link or unlink an extension; every rebuild
 * writes the phone's whole set of files, which is safe to repeat.
 */
export async function regeneratePhoneFiles(mac: string | null | undefined, _opts: { assocOnly?: boolean } = {}): Promise<PhoneFilesResult> {
  const normalized = normalizeMac(mac);
  if (!normalized || normalized === NO_MAC.toLowerCase()) {
    return { ok: true, skipped: true, message: 'No phone is associated, so there are no files to rebuild.' };
  }
  return generatePhoneFiles(normalized);
}

/**
 * Remove a deleted extension's Digium phone profile (phoneprov/phone_<ext>.cfg and its line in
 * res_digium_phone.conf). `ext` must be digits only. Best effort: returns what could not be done.
 */
export async function removeDigiumProfile(ext: string): Promise<string[]> {
  if (!/^\d{1,11}$/.test(ext)) return ['invalid extension'];
  return dropProfile(ext);
}

const TFTP_DIR = '/tftpboot';

/**
 * Remove a deleted phone's provisioning files, the same set PhoneManager's DeletePhone removes:
 * /tftpboot/*_<mac without colons>.* (MAC in lower case, as stored). Best effort: returns what
 * could not be done.
 */
export async function removeTftpFiles(mac: string): Promise<string[]> {
  const normalized = normalizeMac(mac);
  if (!normalized) return ['invalid MAC address'];
  // normalized is validated hex, so it is safe inside a regular expression.
  const re = new RegExp(`^[^/]+_${normalized.replace(/:/g, '')}\\.[^/]+$`);
  const problems: string[] = [];
  let names: string[];
  try {
    names = await fs.promises.readdir(TFTP_DIR);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    return [`${TFTP_DIR}: ${(e as Error).message}`];
  }
  for (const name of names) {
    if (!re.test(name)) continue;
    try {
      await fs.promises.unlink(path.join(TFTP_DIR, name));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') problems.push(`${name}: ${(e as Error).message}`);
    }
  }
  return problems;
}
