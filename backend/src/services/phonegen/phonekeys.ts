/**
 * Personal phone keys: the BLF keys a person sets for their own phone, as the two files DPMA reads.
 *
 *   people file  <ext>.xml     `phonebooks` format: one contact per person, id = the number it dials
 *   key file     smart_blf     one blf_item per key: location, index, contact_id
 *
 *   Digium P   people  /var/www/html/digium_phone_files/<ext>.xml        keys  .../<ext>-BLF.xml
 *   Digium D   people  /var/lib/asterisk/digium_phones/<ext>.xml         keys  /var/www/html/digium_phone_files/<ext>.xml
 *
 * <ext> is the phone's first line. The phone's registered lines take the first keys of every page;
 * the entries fill the free keys page after page, and the file carries no page number: the index
 * simply starts again at the first free key (the phone starts the next page when it goes back down).
 * Pure functions: nothing here touches the database or the disk.
 */

import { DIGIUM_ASSET_DIR, DIGIUM_PHONES_DIR } from './util';

export interface KeyEntry {
  first_name: string;
  last_name: string;
  organization: string;
  /** What the key dials, and the contact id. */
  number: string;
}

export interface KeyLayout {
  /** The model read from phones.code (P325, D65, ...), upper case; '' when it could not be read. */
  model: string;
  supported: boolean;
  /** Why not, when unsupported. */
  reason: string;
  family: 'digiump' | 'digium';
  /** Keys on one page (main keys, or the side panel's). */
  keys: number;
  pages: number;
  /** `location` written in the key file. */
  location: 'main' | 'side';
  /** Keys the registered lines hold on every page (0 on the D70 side panel). */
  reserved: number;
  /** Free keys on one page. */
  perPage: number;
  /** Most entries the phone can show. */
  max: number;
}

interface ModelSpec {
  keys: number;
  pages: number;
  location: 'main' | 'side';
  /** The lines sit on these keys, so they are not free. False for the D70's separate side panel. */
  linesOnKeys: boolean;
  /** No presence (D80) or no line keys (P310, P315). */
  none?: string;
}

const SPECS: Record<string, ModelSpec> = {
  P325: { keys: 12, pages: 20, location: 'main', linesOnKeys: true },
  P330: { keys: 12, pages: 20, location: 'main', linesOnKeys: true },
  P320: { keys: 4, pages: 1, location: 'main', linesOnKeys: true },
  P310: { keys: 0, pages: 1, location: 'main', linesOnKeys: true, none: 'The P310 has no line keys.' },
  P315: { keys: 0, pages: 1, location: 'main', linesOnKeys: true, none: 'The P315 has no line keys.' },
  D40: { keys: 2, pages: 1, location: 'main', linesOnKeys: true },
  D45: { keys: 2, pages: 1, location: 'main', linesOnKeys: true },
  D60: { keys: 2, pages: 1, location: 'main', linesOnKeys: true },
  D62: { keys: 2, pages: 1, location: 'main', linesOnKeys: true },
  D65: { keys: 6, pages: 4, location: 'main', linesOnKeys: true },
  D70: { keys: 20, pages: 5, location: 'side', linesOnKeys: false },
  D80: { keys: 0, pages: 1, location: 'main', linesOnKeys: true, none: 'The D80 has no presence.' },
};

/** `P320-12` / `D62-2_6_1` -> P320 / D62. */
export function modelOf(code: string): string {
  const m = /^\s*([PD]\d{2,3})/i.exec(code ?? '');
  return m ? m[1].toUpperCase() : '';
}

/** What a phone can show: its model's keys and pages, less the keys its `lineCount` lines hold. */
export function keyLayout(type: string, code: string, lineCount: number): KeyLayout {
  const family: KeyLayout['family'] = type.toLowerCase().includes('digiump') ? 'digiump' : 'digium';
  const model = modelOf(code);
  const base = { model, family, keys: 0, pages: 1, location: 'main' as const, reserved: 0, perPage: 0, max: 0 };
  if (!/^digium/i.test(type)) return { ...base, supported: false, reason: 'Personal keys are for Digium phones only.' };
  const spec = SPECS[model];
  if (!spec) return { ...base, supported: false, reason: model ? `OpDesk does not know the key layout of the ${model}.` : 'The phone model could not be read.' };
  if (spec.none) return { ...base, supported: false, reason: spec.none };
  const reserved = spec.linesOnKeys ? Math.min(Math.max(lineCount, 0), spec.keys) : 0;
  const perPage = spec.keys - reserved;
  return {
    model, family, supported: perPage > 0, reason: perPage > 0 ? '' : `All ${spec.keys} keys are taken by the phone's lines.`,
    keys: spec.keys, pages: spec.pages, location: spec.location, reserved, perPage, max: perPage * spec.pages,
  };
}

/** Where a position lands: its page (from 1) and the key index written in the file. */
export function keySlot(layout: KeyLayout, position: number): { page: number; index: number } {
  return { page: Math.floor(position / layout.perPage) + 1, index: layout.reserved + (position % layout.perPage) };
}

export function keyFilePaths(family: KeyLayout['family'], ext: string): { people: string; keys: string } {
  return family === 'digiump'
    ? { people: `${DIGIUM_ASSET_DIR}/${ext}.xml`, keys: `${DIGIUM_ASSET_DIR}/${ext}-BLF.xml` }
    : { people: `${DIGIUM_PHONES_DIR}/${ext}.xml`, keys: `${DIGIUM_ASSET_DIR}/${ext}.xml` };
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

export function xmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function xmlUnescape(s: string): string {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

export function peopleXml(entries: KeyEntry[]): string {
  let x = '<phonebooks>\n <contacts group_name="BLF" editable="0" id="2">\n';
  for (const e of entries) {
    x += '  <contact\n';
    x += `   id="${xmlEscape(e.number)}"\n`;
    x += `   first_name="${xmlEscape(e.first_name)}"\n`;
    x += `   last_name="${xmlEscape(e.last_name)}"\n`;
    x += '   contact_type="sip"\n';
    x += `   organization="${xmlEscape(e.organization)}">\n`;
    x += '   <actions>\n';
    x += `    <action id="primary" dial="${xmlEscape(e.number)}" name="Dial" label="Dial" />\n`;
    x += '   </actions>\n';
    x += '  </contact>\n';
  }
  x += ' </contacts>\n</phonebooks>\n';
  return x;
}

export function keysXml(entries: KeyEntry[], layout: KeyLayout): string {
  let x = '<config>\n <smart_blf>\n  <blf_items>\n';
  entries.forEach((e, position) => {
    const { index } = keySlot(layout, position);
    x += `   <blf_item location="${layout.location}" index="${index}" contact_id="${xmlEscape(e.number)}">\n`;
    x += '    <behaviors>\n     <behavior press_action="primary" press_function="dial" />\n    </behaviors>\n';
    x += '    <indicators>\n';
    x += '     <indicator target_status="unknown" ring="0" led_state="off"/>\n';
    x += '     <indicator target_status="idle" ring="0" led_color="red" led_state="off"/>\n';
    x += '     <indicator target_status="on_hold" ring="0" led_color="red" led_state="fast"/>\n';
    x += '     <indicator target_status="ringing" ring="0" led_color="green" led_state="on"/>\n';
    x += '     <indicator target_status="on_the_phone" ring="0" led_color="green" led_state="fast"/>\n';
    x += '    </indicators>\n   </blf_item>\n';
  });
  x += '  </blf_items>\n </smart_blf>\n</config>\n';
  return x;
}

// ---------------------------------------------------------------------------
// Reading (the first time, from the files already on the server)
// ---------------------------------------------------------------------------

function attrs(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of s.matchAll(/([A-Za-z_][\w:-]*)\s*=\s*"([^"]*)"/g)) out[m[1]] = xmlUnescape(m[2]);
  return out;
}

/** The contacts of a people file, by id. */
export function parsePeople(xml: string): Map<string, KeyEntry> {
  const out = new Map<string, KeyEntry>();
  for (const m of xml.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<contact\s([\s\S]*?)<\/contact>/g)) {
    const head = /^([^>]*)>/.exec(m[1])?.[1] ?? '';
    const a = attrs(head);
    const dial = attrs(/<action\b([^>]*)>/.exec(m[1])?.[1] ?? '').dial || a.id || '';
    const number = dial.trim();
    if (!number) continue;
    out.set((a.id ?? number).trim(), {
      first_name: a.first_name ?? '', last_name: a.last_name ?? '', organization: a.organization ?? '', number,
    });
  }
  return out;
}

/** The keys of a key file in file order: [{ location, index, contact_id }]. */
export function parseKeys(xml: string): { location: string; index: number; contact_id: string }[] {
  const out: { location: string; index: number; contact_id: string }[] = [];
  for (const m of xml.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<blf_item\b([^>]*)>/g)) {
    const a = attrs(m[1]);
    if (a.contact_id === undefined) continue;
    out.push({ location: a.location ?? 'main', index: Number(a.index), contact_id: a.contact_id.trim() });
  }
  return out;
}

/** The entries a phone's current files describe, in key order, for the layout's key location. */
export function entriesFromFiles(peopleXml_: string, keysXml_: string, layout: KeyLayout): KeyEntry[] {
  const people = parsePeople(peopleXml_);
  const seen = new Set<string>();
  const out: KeyEntry[] = [];
  for (const k of parseKeys(keysXml_)) {
    if (k.location !== layout.location) continue;
    const p = people.get(k.contact_id);
    if (!p || seen.has(p.number)) continue;
    seen.add(p.number);
    out.push(p);
  }
  return out;
}
