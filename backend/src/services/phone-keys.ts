/**
 * Work -> Personal Contacts: a person's own BLF keys, kept in order in OpDesk's database and
 * written to the two DPMA files of their phone (see phonegen/phonekeys.ts for the formats).
 *
 * The list belongs to the phone, named by its first line. A user edits the phone of their own
 * extension; an admin may open any Digium phone. A save stores the list, writes both files, then
 * asks Asterisk to reload the DPMA module and reconfigure that one phone. The first time a phone
 * is opened its list is read from the files already on the server, so nothing starts from blank
 * and a first save does not drop what the phone has today.
 */

import * as fs from 'fs';
import { HttpError } from '../api/http-error';
import { getLogger } from '../core/logger';
import { execute, query, queryOne, withTransaction } from '../db/pool';
import { subprocessRun } from './dialplan';
import { ownExtension } from './my-extension';
import { loadContext } from './phonegen/loader';
import { entriesFromFiles, keyFilePaths, keyLayout, keysXml, peopleXml, type KeyEntry, type KeyLayout } from './phonegen/phonekeys';
import { distinctLines, has, parseCallerId, primaryLine } from './phonegen/util';
import { writeAtomic } from './phonegen/writer';

const log = getLogger('services.phone-keys');

const MAX_FILE_BYTES = 1024 * 1024;
const NUMBER_RE = /^\d{1,15}$/;

export interface PhoneKeysView {
  /** The extension the page was opened for. */
  extension: string;
  /** The phone's first line: it names the files. */
  phone_ext: string;
  mac: string;
  type: string;
  layout: KeyLayout;
  lines: { ext: string; name: string }[];
  /** Digium D phones read these files only while their BLF feature is on. */
  blf_enabled: boolean;
  /** The list was read from the phone's files because it has not been saved in OpDesk yet. */
  imported: boolean;
  /** The company of the phone's first line: the default for a new entry. */
  default_organization: string;
  entries: KeyEntry[];
  warnings: string[];
}

export interface SaveOutcome {
  /** The list is stored and both files were written. */
  saved: boolean;
  /** Asterisk reloaded DPMA and reconfigured the phone. */
  applied: boolean;
  problems: string[];
}

async function resolvePhone(extension: string) {
  const row = await queryOne('SELECT mac FROM nss_conf WHERE name = ?', [extension], 'pbx');
  const mac = String(row?.mac ?? '').trim().toLowerCase();
  if (!mac || /xx:xx/.test(mac)) throw new HttpError(404, `Extension ${extension} has no phone yet`);
  const ctx = await loadContext(mac);
  if (!ctx) throw new HttpError(404, `Extension ${extension} has no phone yet`);
  const lines = distinctLines(ctx.lines);
  const first = primaryLine(lines);
  if (!first) throw new HttpError(404, `Extension ${extension} has no phone yet`);
  return { ctx, lines, phoneExt: first.ext, layout: keyLayout(ctx.type, ctx.code, lines.length) };
}

/** Which extension a request is for: the caller's own, or (admins only) the one asked for. */
export function targetExtension(role: string, ownExt: string | null, requested: unknown): string {
  const asked = String(requested ?? '').trim();
  if (asked && asked !== String(ownExt ?? '').trim()) {
    if (role !== 'admin') throw new HttpError(403, 'You can only change the keys of your own phone');
    if (!/^\d{3,4}$/.test(asked)) throw new HttpError(400, 'Invalid extension');
    return asked;
  }
  return ownExtension(ownExt);
}

async function readCapped(file: string): Promise<string> {
  try {
    const st = await fs.promises.stat(file);
    if (st.size > MAX_FILE_BYTES) return '';
    return await fs.promises.readFile(file, 'utf8');
  } catch {
    return '';
  }
}

export async function getPhoneKeys(role: string, ownExt: string | null, requested: unknown): Promise<PhoneKeysView> {
  const extension = targetExtension(role, ownExt, requested);
  const { ctx, lines, phoneExt, layout } = await resolvePhone(extension);
  const warnings: string[] = [];
  const stored = await queryOne('SELECT phone_ext FROM phone_key_lists WHERE phone_ext = ?', [phoneExt], 'app');
  let entries: KeyEntry[];
  let imported = false;
  if (stored) {
    const rows = await query('SELECT first_name, last_name, organization, number FROM phone_keys WHERE phone_ext = ? ORDER BY position', [phoneExt], 'app');
    entries = rows.map((r) => ({ first_name: String(r.first_name), last_name: String(r.last_name), organization: String(r.organization), number: String(r.number) }));
  } else {
    imported = true;
    const paths = keyFilePaths(layout.family, phoneExt);
    entries = layout.supported ? entriesFromFiles(await readCapped(paths.people), await readCapped(paths.keys), layout) : [];
    if (layout.supported && entries.length > layout.max) {
      warnings.push(`The phone's files list ${entries.length} keys but the ${layout.model} shows ${layout.max}. Remove ${entries.length - layout.max} before saving.`);
    }
  }
  return {
    extension,
    phone_ext: phoneExt,
    mac: ctx.mac,
    type: ctx.type,
    layout,
    lines: lines.map((l) => ({ ext: l.ext, name: parseCallerId(l.callerid).name || l.ext })),
    blf_enabled: layout.family === 'digiump' ? true : ctx.features.some((f) => has(f.feature, 'blf') && f.value === 'on'),
    imported,
    default_organization: ctx.company?.company ?? '',
    entries,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Save
// ---------------------------------------------------------------------------

const clean = (v: unknown, max: number): string => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** The entries of a request, checked and cleaned, or a 400 naming the row. */
export function validateEntries(raw: unknown, layout: KeyLayout): KeyEntry[] {
  if (!Array.isArray(raw)) throw new HttpError(400, 'entries must be a list');
  if (!layout.supported) throw new HttpError(400, layout.reason);
  if (raw.length > layout.max) throw new HttpError(400, `The ${layout.model} has room for ${layout.max} keys; the list has ${raw.length}`);
  const seen = new Set<string>();
  return raw.map((r, i) => {
    const row = typeof r === 'object' && r !== null ? (r as Record<string, unknown>) : {};
    const e: KeyEntry = {
      first_name: clean(row.first_name, 64),
      last_name: clean(row.last_name, 64),
      organization: clean(row.organization, 100),
      number: String(row.number ?? '').replace(/[\s-]/g, ''),
    };
    if (!NUMBER_RE.test(e.number)) throw new HttpError(400, `Key ${i + 1}: the number must be 1 to 15 digits`);
    if (!e.first_name && !e.last_name) throw new HttpError(400, `Key ${i + 1}: enter a name`);
    if (seen.has(e.number)) throw new HttpError(400, `${e.number} is on the list twice`);
    seen.add(e.number);
    return e;
  });
}

let applyQueue: Promise<unknown> = Promise.resolve();
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = applyQueue.then(fn, fn);
  applyQueue = run.catch(() => undefined);
  return run;
}

const ASTERISK_ERROR = /no such command|unable to|failed|not (?:loaded|found)|invalid/i;

/** Reload DPMA, then reconfigure one phone. Returns what went wrong. */
export async function reloadAndReconfigure(mac: string): Promise<string[]> {
  const macNc = mac.replace(/:/g, '').toLowerCase();
  const problems: string[] = [];
  const steps: [string, string][] = [
    ['reload', 'module reload res_digium_phones.so'],
    ['reconfigure', `digium_phones reconfigure phone ${macNc}`],
  ];
  for (const [what, cmd] of steps) {
    try {
      const r = await subprocessRun(['asterisk', '-rx', cmd], { timeout: 30 });
      const out = `${r.stdout}\n${r.stderr}`.trim();
      if (r.returncode !== 0 || ASTERISK_ERROR.test(out)) problems.push(`${what}: ${out.slice(0, 200) || `exit ${r.returncode}`}`);
    } catch (e) {
      problems.push(`${what}: ${String(e).slice(0, 200)}`);
    }
  }
  return problems;
}

export async function savePhoneKeys(role: string, ownExt: string | null, requested: unknown, rawEntries: unknown, actor: string): Promise<SaveOutcome & { phone_ext: string; count: number }> {
  const extension = targetExtension(role, ownExt, requested);
  const { ctx, phoneExt, layout } = await resolvePhone(extension);
  const entries = validateEntries(rawEntries, layout);

  await withTransaction(async (conn) => {
    await execute('DELETE FROM phone_keys WHERE phone_ext = ?', [phoneExt], conn);
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      await execute(
        'INSERT INTO phone_keys (phone_ext, position, first_name, last_name, organization, number) VALUES (?, ?, ?, ?, ?, ?)',
        [phoneExt, i, e.first_name, e.last_name, e.organization, e.number],
        conn,
      );
    }
    await execute(
      'INSERT INTO phone_key_lists (phone_ext, updated_by) VALUES (?, ?) ON DUPLICATE KEY UPDATE updated_by = VALUES(updated_by), updated_at = CURRENT_TIMESTAMP',
      [phoneExt, actor.slice(0, 64)],
      conn,
    );
  }, 'app');

  const problems: string[] = [];
  const paths = keyFilePaths(layout.family, phoneExt);
  try {
    await writeAtomic(paths.people, peopleXml(entries));
    await writeAtomic(paths.keys, keysXml(entries, layout));
  } catch (e) {
    problems.push(`files: ${(e as Error).message}`);
    log.warning('Phone keys for %s: %s', phoneExt, problems[0]);
    return { saved: false, applied: false, problems, phone_ext: phoneExt, count: entries.length };
  }
  problems.push(...(await serialized(() => reloadAndReconfigure(ctx.mac))));
  if (problems.length) log.warning('Phone keys for %s: %s', phoneExt, problems.join('; '));
  return { saved: true, applied: problems.length === 0, problems, phone_ext: phoneExt, count: entries.length };
}

/** Admin picker: the Digium phones, one row per phone (its first line). */
export async function listKeyPhones(): Promise<{ ext: string; name: string; mac: string; model: string }[]> {
  const rows = await query(
    `SELECT n.name, n.callerid, n.mac, p.code
       FROM nss_conf n JOIN phones p ON p.mac = n.mac
      WHERE n.line = 1 AND n.mac NOT LIKE '%xx:xx%' AND p.type LIKE 'digium%'
      ORDER BY n.name`,
    [],
    'pbx',
  );
  return rows.map((r) => ({
    ext: String(r.name),
    name: parseCallerId(String(r.callerid ?? '')).name || String(r.name),
    mac: String(r.mac),
    model: String(r.code ?? '').split('-')[0].toUpperCase(),
  }));
}
