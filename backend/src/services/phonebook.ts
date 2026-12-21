/**
 * The phonebook (Contacts page): read from the Digium phonebook file the phones themselves load,
 * /var/lib/asterisk/digium_phones/global.xml (PHONEBOOK_FILE overrides). OpDesk only reads it;
 * whatever writes the file stays in charge of its contents.
 *
 *   <phonebooks><contacts>
 *     <contact first_name=".." last_name=".." account_id="3001" organization="..">
 *       <numbers><number dial="3001" label="Extension" primary="1" /></numbers>
 *     </contact>
 *   </contacts></phonebooks>
 *
 * Later, other phone models build their own phonebooks and BLF lists from this same list.
 */

import { promises as fsp } from 'fs';
import * as path from 'path';
import { env } from '../core/config';
import { DIGIUM_PHONES_DIR } from './phonegen/util';

export const PHONEBOOK_FILE = env('PHONEBOOK_FILE', path.join(DIGIUM_PHONES_DIR, 'global.xml'));

export interface PhonebookNumber {
  dial: string;
  label: string;
  primary: boolean;
}

export interface PhonebookContact {
  /** "First Last", whichever parts exist. */
  name: string;
  first_name: string;
  last_name: string;
  /** The extension (account_id), or '' for an outside contact. */
  extension: string;
  company: string;
  /** What to dial: the primary number, else the first, else the extension. */
  phone: string;
  numbers: PhonebookNumber[];
}

export interface Phonebook {
  /** False when the file is not there (or not readable). */
  available: boolean;
  file: string;
  /** The file's modification time, ISO. */
  updated_at: string | null;
  contacts: PhonebookContact[];
  error?: string;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decode(s: string): string {
  return s.replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|(amp|lt|gt|quot|apos));/g, (_m, dec, hex, name) =>
    name ? ENTITIES[name] : String.fromCodePoint(Number(dec ?? parseInt(hex, 16))));
}

/** Attributes of one tag's text; `"` or `'` quoted, newlines between them allowed. */
function attrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) out[m[1]] = decode(m[2] ?? m[3] ?? '');
  return out;
}

/** Parse the text of a phonebook file. Contacts without a name or a number are skipped. */
export function parsePhonebook(xml: string): PhonebookContact[] {
  const text = xml.replace(/<!--[\s\S]*?-->/g, '');
  const contacts: PhonebookContact[] = [];
  for (const m of text.matchAll(/<contact\b([^>]*?)(\/>|>([\s\S]*?)<\/contact>)/g)) {
    const a = attrs(m[1]);
    const numbers: PhonebookNumber[] = [...(m[3] ?? '').matchAll(/<number\b([^>]*?)\/?>/g)].map((n) => {
      const x = attrs(n[1]);
      return { dial: (x.dial ?? '').trim(), label: x.label ?? '', primary: x.primary === '1' || x.primary === 'true' };
    }).filter((n) => n.dial);
    const first = (a.first_name ?? '').trim();
    const last = (a.last_name ?? '').trim();
    const extension = (a.account_id ?? '').trim();
    const phone = (numbers.find((n) => n.primary) ?? numbers[0])?.dial || extension;
    const name = [first, last].filter(Boolean).join(' ');
    if (!phone || !(name || extension)) continue;
    contacts.push({ name: name || extension, first_name: first, last_name: last, extension, company: (a.organization ?? '').trim(), phone, numbers });
  }
  return contacts;
}

export async function readPhonebook(file = PHONEBOOK_FILE): Promise<Phonebook> {
  try {
    const [text, st] = await Promise.all([fsp.readFile(file, 'utf8'), fsp.stat(file)]);
    return { available: true, file, updated_at: st.mtime.toISOString(), contacts: parsePhonebook(text) };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    const error = code === 'ENOENT' ? 'The phonebook file does not exist' : code === 'EACCES' ? 'The phonebook file cannot be read (permissions)' : `The phonebook file cannot be read: ${(e as Error)?.message}`;
    return { available: false, file, updated_at: null, contacts: [], error };
  }
}
