/**
 * Calendar (admin only): company holidays, one row per holiday in asterisk.holiday
 * (id, start_date, end_date, cdr, recording_id). The dialplan reads that table.
 *
 *  - `cdr` is a company's CDR number (companys.cdr); NULL means the holiday applies to every company.
 *  - Start and end are plain local date-times. A whole-day holiday runs 00:00:00 to 23:59:59.
 *  - `recording_id` names an uploaded greeting: the file is <SOUND_DIR>/<recording_id>.<ext>, stored exactly
 *    as uploaded, with the extension of the uploaded file (nothing is converted; the admin supplies a format
 *    Asterisk can play, normally G.722). Asterisk plays it as
 *    custom/<recording_id>. A recording is never deleted by OpDesk, so a detached one only stops being
 *    referenced (a replacement overwrites that holiday's own file).
 */

import * as fs from 'fs';
import * as path from 'path';
import { env } from '../core/config';
import { execute, query, queryOne } from '../db/pool';
import { ProvisioningError } from './provisioning';

export const SOUND_DIR = '/var/lib/asterisk/sounds/custom';
/** The most audio accepted (G.722 is 8 KB a second, so this is over ten minutes). It travels as base64 and nginx allows 25 MB. */
export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

/** The table is `holiday`; HOLIDAY_TABLE overrides it. Only a plain identifier is accepted. */
export function holidayTable(): string {
  const name = env('HOLIDAY_TABLE', 'holiday').trim();
  if (!/^[A-Za-z0-9_]{1,64}$/.test(name)) throw new ProvisioningError(500, 'HOLIDAY_TABLE is not a valid table name');
  return `\`${name}\``;
}

export interface HolidayRow {
  id: number;
  /** 'YYYY-MM-DD HH:MM:SS' */
  start_date: string;
  end_date: string;
  /** null = all companies */
  cdr: number | null;
  /** The company's name, '' for all companies or an unknown CDR. */
  company: string;
  /** False when `cdr` is set but no such company exists. */
  known: boolean;
  recording_id: number | null;
  /** The recording file exists on disk. */
  has_recording: boolean;
}

export interface HolidayInput {
  start_date: string;
  end_date: string;
  cdr: number | null;
}

export interface HolidayOptions {
  companies: { cdr: number; company: string }[];
}

const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v));

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/;

/** A date-time as 'YYYY-MM-DD HH:MM:SS' (a bare date means 00:00:00), or null when it is not one. */
export function normalizeDateTime(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const m = DATE_RE.exec(v.trim());
  if (!m) return null;
  const [y, mo, d, h, mi, s] = [m[1], m[2], m[3], m[4] ?? '00', m[5] ?? '00', m[6] ?? '00'].map(Number);
  const probe = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d || h > 23 || mi > 59 || s > 59) return null;
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(y, 4)}-${p(mo)}-${p(d)} ${p(h)}:${p(mi)}:${p(s)}`;
}

export function parseHolidayInput(body: unknown): HolidayInput {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const start = normalizeDateTime(b.start_date);
  const end = normalizeDateTime(b.end_date);
  if (!start) throw new ProvisioningError(400, 'The start must be a date and time (YYYY-MM-DD HH:MM)');
  if (!end) throw new ProvisioningError(400, 'The end must be a date and time (YYYY-MM-DD HH:MM)');
  if (end < start) throw new ProvisioningError(400, 'The end is before the start');
  let cdr: number | null = null;
  const raw = b.cdr;
  if (raw !== null && raw !== undefined && raw !== '' && raw !== 'all') {
    const s = String(raw).trim();
    if (!/^\d{1,5}$/.test(s) || Number(s) < 1 || Number(s) > 32767) throw new ProvisioningError(400, 'Choose a company, or All');
    cdr = Number(s);
  }
  return { start_date: start, end_date: end, cdr };
}

export function parseHolidayId(raw: unknown): number {
  const s = String(raw ?? '').trim();
  if (!/^\d{1,9}$/.test(s) || Number(s) < 1) throw new ProvisioningError(400, 'Invalid holiday id');
  return Number(s);
}

const SELECT_COLUMNS = `id, DATE_FORMAT(start_date, '%Y-%m-%d %H:%i:%s') AS start_date,
  DATE_FORMAT(end_date, '%Y-%m-%d %H:%i:%s') AS end_date, cdr, recording_id`;

export async function getHolidayOptions(): Promise<HolidayOptions> {
  const rows = await query('SELECT cdr, company FROM companys ORDER BY company', [], 'pbx');
  return { companies: rows.map((r) => ({ cdr: Number(r.cdr), company: str(r.company) })) };
}

export function recordingPath(id: number, ext: string, dir = SOUND_DIR): string {
  return path.join(dir, `${id}.${ext}`);
}

/** The files in the sounds folder that belong to a recording id (any extension). */
export function recordingFiles(id: number, dir = SOUND_DIR): string[] {
  try {
    return fs.readdirSync(dir).filter((f) => f.startsWith(`${id}.`) && /^\d+\.[A-Za-z0-9]{1,8}$/.test(f));
  } catch {
    return [];
  }
}

/** Holidays, soonest first. Pass `from`/`to` ('YYYY-MM-DD') to limit them to those overlapping the span. */
export async function listHolidays(opts: { from?: string; to?: string; dir?: string } = {}): Promise<HolidayRow[]> {
  const where: string[] = [];
  const params: string[] = [];
  const from = opts.from ? normalizeDateTime(opts.from) : null;
  const to = opts.to ? normalizeDateTime(`${opts.to.slice(0, 10)} 23:59:59`) : null;
  if (from) {
    where.push('end_date >= ?');
    params.push(from);
  }
  if (to) {
    where.push('start_date <= ?');
    params.push(to);
  }
  const [rows, companies] = await Promise.all([
    query(`SELECT ${SELECT_COLUMNS} FROM ${holidayTable()}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY start_date, id`, params, 'pbx'),
    query('SELECT cdr, company FROM companys', [], 'pbx'),
  ]);
  const names = new Map<number, string>(companies.map((c) => [Number(c.cdr), str(c.company)]));
  return rows.map((r) => {
    const cdr = r.cdr === null || r.cdr === undefined ? null : Number(r.cdr);
    const rec = r.recording_id === null || r.recording_id === undefined ? null : Number(r.recording_id);
    return {
      id: Number(r.id),
      start_date: str(r.start_date),
      end_date: str(r.end_date),
      cdr,
      company: cdr === null ? '' : names.get(cdr) ?? '',
      known: cdr === null || names.has(cdr),
      recording_id: rec,
      has_recording: rec !== null && recordingFiles(rec, opts.dir).length > 0,
    };
  });
}

async function assertCompany(cdr: number | null, existing?: number | null): Promise<void> {
  if (cdr === null || cdr === existing) return;
  if (!(await queryOne('SELECT cdr FROM companys WHERE cdr = ?', [cdr], 'pbx'))) throw new ProvisioningError(400, `There is no company with CDR ${cdr}`);
}

export async function createHoliday(input: HolidayInput): Promise<{ id: number }> {
  await assertCompany(input.cdr);
  const res = await execute(`INSERT INTO ${holidayTable()} (start_date, end_date, cdr) VALUES (?, ?, ?)`, [input.start_date, input.end_date, input.cdr], 'pbx');
  return { id: Number(res.insertId) };
}

async function getRow(id: number): Promise<Record<string, unknown>> {
  const row = await queryOne(`SELECT ${SELECT_COLUMNS} FROM ${holidayTable()} WHERE id = ?`, [id], 'pbx');
  if (!row) throw new ProvisioningError(404, `Holiday ${id} not found`);
  return row;
}

export async function updateHoliday(id: number, input: HolidayInput): Promise<{ id: number }> {
  const row = await getRow(id);
  await assertCompany(input.cdr, row.cdr === null || row.cdr === undefined ? null : Number(row.cdr));
  await execute(`UPDATE ${holidayTable()} SET start_date = ?, end_date = ?, cdr = ? WHERE id = ?`, [input.start_date, input.end_date, input.cdr, id], 'pbx');
  return { id };
}

/** Delete the holiday row. Its recording file is left on disk. */
export async function deleteHoliday(id: number): Promise<{ id: number; start_date: string; recording_id: number | null }> {
  const row = await getRow(id);
  await execute(`DELETE FROM ${holidayTable()} WHERE id = ?`, [id], 'pbx');
  return { id, start_date: str(row.start_date), recording_id: row.recording_id == null ? null : Number(row.recording_id) };
}

// ---------------------------------------------------------------------------
// Recordings
// ---------------------------------------------------------------------------

/** The numeric file names (without extension) already in the sounds folder. */
async function usedNumbers(dir: string): Promise<number[]> {
  try {
    return (await fs.promises.readdir(dir)).map((f) => /^(\d{1,9})\.[A-Za-z0-9]+$/.exec(f)).filter((m): m is RegExpExecArray => !!m).map((m) => Number(m[1]));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
}

/** Owner of the sounds folder's files, so Asterisk can read what OpDesk (root) writes. */
async function asteriskOwner(dir: string): Promise<{ uid: number; gid: number } | null> {
  try {
    const st = await fs.promises.stat(dir);
    return { uid: st.uid, gid: st.gid };
  } catch {
    return null;
  }
}

export interface StoredRecording {
  id: number;
  recording_id: number;
  bytes: number;
}

/**
 * Store an uploaded G.722 file as the holiday's recording. A holiday that already has a recording of its own
 * keeps its number and the file is replaced; otherwise a new number is taken that no holiday row and no
 * file in the folder uses, so nothing that exists is overwritten.
 */
export async function setRecording(id: number, filename: string, base64: unknown, dir = SOUND_DIR): Promise<StoredRecording> {
  const row = await getRow(id);
  if (typeof base64 !== 'string' || base64.length === 0) throw new ProvisioningError(400, 'No audio file was sent');
  if (base64.length > Math.ceil((MAX_UPLOAD_BYTES * 4) / 3) + 8) throw new ProvisioningError(400, `The file is larger than ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`);
  const ext = /\.([A-Za-z0-9]{1,8})$/.exec(typeof filename === 'string' ? filename : '')?.[1].toLowerCase();
  if (!ext) throw new ProvisioningError(400, 'The file name needs an extension, such as recording.g722');
  const raw = Buffer.from(base64, 'base64');
  if (raw.length === 0) throw new ProvisioningError(400, 'The file is empty');
  if (raw.length > MAX_UPLOAD_BYTES) throw new ProvisioningError(400, `The file is larger than ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`);
  const current = row.recording_id == null ? null : Number(row.recording_id);
  let recordingId: number;
  if (current !== null) {
    const shared = await queryOne(`SELECT id FROM ${holidayTable()} WHERE recording_id = ? AND id <> ?`, [current, id], 'pbx');
    recordingId = shared ? -1 : current;
  } else {
    recordingId = -1;
  }
  if (recordingId === -1) {
    const tableMax = await queryOne(`SELECT MAX(recording_id) AS m FROM ${holidayTable()}`, [], 'pbx');
    recordingId = Math.max(Number(tableMax?.m) || 0, ...(await usedNumbers(dir)), 0) + 1;
  }

  await fs.promises.mkdir(dir, { recursive: true });
  const target = recordingPath(recordingId, ext, dir);
  const tmp = `${target}.opdesk-${process.pid}.tmp`;
  try {
    await fs.promises.writeFile(tmp, raw, { mode: 0o644 });
    const owner = await asteriskOwner(dir);
    if (owner) await fs.promises.chown(tmp, owner.uid, owner.gid).catch(() => undefined);
    await fs.promises.rename(tmp, target);
    // This holiday's own earlier file in another format would otherwise still be played by Asterisk.
    if (recordingId === current) {
      for (const f of recordingFiles(recordingId, dir)) if (path.join(dir, f) !== target) await fs.promises.unlink(path.join(dir, f)).catch(() => undefined);
    }
  } catch (e) {
    await fs.promises.unlink(tmp).catch(() => undefined);
    throw e;
  }
  await execute(`UPDATE ${holidayTable()} SET recording_id = ? WHERE id = ?`, [recordingId, id], 'pbx');
  return { id, recording_id: recordingId, bytes: raw.length };
}

/** Detach the recording from the holiday. The file stays where it is. */
export async function clearRecording(id: number): Promise<{ id: number; recording_id: number | null }> {
  const row = await getRow(id);
  await execute(`UPDATE ${holidayTable()} SET recording_id = NULL WHERE id = ?`, [id], 'pbx');
  return { id, recording_id: row.recording_id == null ? null : Number(row.recording_id) };
}
