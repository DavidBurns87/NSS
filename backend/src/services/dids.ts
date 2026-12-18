/**
 * DIDs (admin only): the phone numbers that reach this PBX and the extension each one rings.
 * One row per number in asterisk.DIDs (id, ext, DID). The dialplan reads that table, so a change
 * here takes effect on the next call, with no reload.
 *
 * `ext` is a number of 3 to 5 digits (the column holds five): normally an extension, but a ring
 * group, queue or other destination number is allowed too, so it is not required to be a SIP
 * user. A number with no destination is stored with an empty ext, as the extension delete does.
 */

import { nameFromCallerId } from '../db/manager/pbx';
import { dbErrno, execute, query, queryOne } from '../db/pool';
import { advertiseDids, withdrawDids } from './dundi-dids';
import { ProvisioningError } from './provisioning';

const ER_DUP_ENTRY = 1062;

/** A range larger than this needs the caller to confirm it (the page asks the person to). */
export const RANGE_CONFIRM_ABOVE = 100;
/** The most numbers one range request adds. */
export const RANGE_MAX = 1000;

export interface DidRow {
  id: number;
  did: string;
  /** Destination number, '' when the DID is not mapped. */
  ext: string;
  /** The extension's name, when `ext` is one of this PBX's extensions. */
  name: string;
  /** False when `ext` is set but is not an extension (a ring group or queue, or a stale number). */
  known: boolean;
}

export interface DidInput {
  did: string;
  ext: string;
}

/** What a write returns: the row, and anything about the DUNDi file that did not work. */
export interface DidWrite {
  id: number;
  did: string;
  ext: string;
  warnings: string[];
}

export interface DidOptions {
  extensions: { ext: string; name: string }[];
}

const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v));

/** Check a posted body. The number may carry spaces, dashes, dots or brackets; they are dropped. */
export function parseDidInput(body: unknown): DidInput {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const rawDid = typeof b.did === 'string' ? b.did : typeof b.did === 'number' ? String(b.did) : '';
  const did = rawDid.replace(/[\s().-]/g, '');
  if (!did) throw new ProvisioningError(400, 'The DID is required');
  if (!/^\d+$/.test(did)) throw new ProvisioningError(400, 'A DID is digits only (spaces, dashes and brackets are ignored)');
  if (did.length < 3 || did.length > 10) {
    throw new ProvisioningError(400, 'A DID is 3 to 10 digits, without the country code');
  }
  const ext = typeof b.ext === 'string' ? b.ext.trim() : typeof b.ext === 'number' ? String(b.ext) : '';
  if (ext && !/^\d{3,5}$/.test(ext)) throw new ProvisioningError(400, 'The destination must be 3 to 5 digits, or empty');
  return { did, ext };
}

/** Parse the id from the URL. */
export function parseDidId(raw: unknown): number {
  const s = String(raw ?? '').trim();
  if (!/^\d{1,9}$/.test(s) || Number(s) < 1) throw new ProvisioningError(400, 'Invalid DID id');
  return Number(s);
}

export async function listDids(): Promise<DidRow[]> {
  const [rows, exts] = await Promise.all([
    query('SELECT id, ext, DID FROM DIDs ORDER BY DID', [], 'pbx'),
    query('SELECT name, callerid FROM nss_conf', [], 'pbx'),
  ]);
  const names = new Map<string, string>();
  for (const e of exts) names.set(str(e.name), nameFromCallerId(e.callerid, str(e.name)));
  return rows.map((r) => {
    const ext = str(r.ext);
    return { id: Number(r.id), did: str(r.DID), ext, name: names.get(ext) ?? '', known: !ext || names.has(ext) };
  });
}

export async function getDidOptions(): Promise<DidOptions> {
  const rows = await query('SELECT name, callerid FROM nss_conf ORDER BY name', [], 'pbx');
  return { extensions: rows.map((r) => ({ ext: str(r.name), name: nameFromCallerId(r.callerid, str(r.name)) })) };
}

async function ensureFree(did: string, exceptId?: number): Promise<void> {
  const clash = await queryOne('SELECT id, ext FROM DIDs WHERE DID = ?', [did], 'pbx');
  if (clash && Number(clash.id) !== exceptId) {
    const where = str(clash.ext) ? ` (it rings ${str(clash.ext)})` : '';
    throw new ProvisioningError(409, `DID ${did} already exists${where}`);
  }
}

export async function createDid(input: DidInput): Promise<DidWrite> {
  await ensureFree(input.did);
  let id: number;
  try {
    const res = await execute('INSERT INTO DIDs (ext, DID) VALUES (?, ?)', [input.ext, input.did], 'pbx');
    id = Number(res.insertId);
  } catch (e) {
    if (dbErrno(e) === ER_DUP_ENTRY) throw new ProvisioningError(409, `DID ${input.did} already exists`);
    throw e;
  }
  return { id, did: input.did, ext: input.ext, warnings: await advertiseDids([input.did]) };
}

export async function updateDid(id: number, input: DidInput): Promise<DidWrite> {
  const current = await queryOne('SELECT id, DID FROM DIDs WHERE id = ?', [id], 'pbx');
  if (!current) throw new ProvisioningError(404, `DID ${id} not found`);
  await ensureFree(input.did, id);
  try {
    await execute('UPDATE DIDs SET ext = ?, DID = ? WHERE id = ?', [input.ext, input.did, id], 'pbx');
  } catch (e) {
    if (dbErrno(e) === ER_DUP_ENTRY) throw new ProvisioningError(409, `DID ${input.did} already exists`);
    throw e;
  }
  // A changed number moves in the DUNDi file too; an unchanged one is only checked to be there.
  const old = str(current.DID);
  const warnings = old && old !== input.did ? await withdrawDids([old]) : [];
  warnings.push(...(await advertiseDids([input.did])));
  return { id, did: input.did, ext: input.ext, warnings };
}

export async function deleteDid(id: number): Promise<DidWrite> {
  const current = await queryOne('SELECT id, ext, DID FROM DIDs WHERE id = ?', [id], 'pbx');
  if (!current) throw new ProvisioningError(404, `DID ${id} not found`);
  await execute('DELETE FROM DIDs WHERE id = ?', [id], 'pbx');
  return { id, did: str(current.DID), ext: str(current.ext), warnings: await withdrawDids([str(current.DID)]) };
}

// ---------------------------------------------------------------------------
// Ranges
// ---------------------------------------------------------------------------

export interface DidRangeInput {
  start: string;
  end: string;
  ext: string;
  /** The caller has confirmed a range of more than RANGE_CONFIRM_ABOVE numbers. */
  confirmed: boolean;
}

export interface DidRangeResult {
  start: string;
  end: string;
  ext: string;
  total: number;
  added: number;
  /** Numbers in the range that were already in the table and were left as they were. */
  skipped: number;
  warnings: string[];
}

/** Check a posted range: two numbers of the same length, start not after end, within RANGE_MAX. */
export function parseDidRangeInput(body: unknown): DidRangeInput {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const start = parseDidInput({ did: b.start, ext: b.ext });
  const end = parseDidInput({ did: b.end, ext: b.ext });
  if (start.did.length !== end.did.length) throw new ProvisioningError(400, 'The first and last number must have the same number of digits');
  if (end.did < start.did) throw new ProvisioningError(400, 'The last number is before the first');
  const total = Number(end.did) - Number(start.did) + 1;
  if (total > RANGE_MAX) throw new ProvisioningError(400, `A range can add at most ${RANGE_MAX} DIDs at once (this one is ${total})`);
  return { start: start.did, end: end.did, ext: start.ext, confirmed: b.confirmed === true };
}

/** The numbers from start to end, keeping leading zeros. */
export function expandRange(start: string, end: string): string[] {
  const out: string[] = [];
  const from = Number(start);
  const to = Number(end);
  for (let n = from; n <= to; n++) out.push(String(n).padStart(start.length, '0'));
  return out;
}

/**
 * Add every number from start to end, all ringing the same destination. Numbers already in the
 * table are left alone and counted as skipped. More than RANGE_CONFIRM_ABOVE numbers is refused
 * unless `confirmed` is set.
 */
export async function createDidRange(input: DidRangeInput): Promise<DidRangeResult> {
  const numbers = expandRange(input.start, input.end);
  if (numbers.length > RANGE_CONFIRM_ABOVE && !input.confirmed) {
    throw new ProvisioningError(400, `This range is ${numbers.length} DIDs; confirm that you want to add more than ${RANGE_CONFIRM_ABOVE}`);
  }
  const placeholders = numbers.map(() => '(?, ?)').join(', ');
  const params = numbers.flatMap((n) => [input.ext, n]);
  // IGNORE leaves a number that is already there (or appears meanwhile) untouched.
  const res = await execute(`INSERT IGNORE INTO DIDs (ext, DID) VALUES ${placeholders}`, params, 'pbx');
  const added = Number(res.affectedRows) || 0;
  // Every number in the range, so the file is complete even for ones the table already had.
  const warnings = await advertiseDids(numbers);
  return { start: input.start, end: input.end, ext: input.ext, total: numbers.length, added, skipped: numbers.length - added, warnings };
}
