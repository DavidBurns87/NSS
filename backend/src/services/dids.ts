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
import { ProvisioningError } from './provisioning';

const ER_DUP_ENTRY = 1062;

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

export async function createDid(input: DidInput): Promise<{ id: number; did: string; ext: string }> {
  await ensureFree(input.did);
  try {
    const res = await execute('INSERT INTO DIDs (ext, DID) VALUES (?, ?)', [input.ext, input.did], 'pbx');
    return { id: Number(res.insertId), did: input.did, ext: input.ext };
  } catch (e) {
    if (dbErrno(e) === ER_DUP_ENTRY) throw new ProvisioningError(409, `DID ${input.did} already exists`);
    throw e;
  }
}

export async function updateDid(id: number, input: DidInput): Promise<{ id: number; did: string; ext: string }> {
  const current = await queryOne('SELECT id FROM DIDs WHERE id = ?', [id], 'pbx');
  if (!current) throw new ProvisioningError(404, `DID ${id} not found`);
  await ensureFree(input.did, id);
  try {
    await execute('UPDATE DIDs SET ext = ?, DID = ? WHERE id = ?', [input.ext, input.did, id], 'pbx');
  } catch (e) {
    if (dbErrno(e) === ER_DUP_ENTRY) throw new ProvisioningError(409, `DID ${input.did} already exists`);
    throw e;
  }
  return { id, did: input.did, ext: input.ext };
}

export async function deleteDid(id: number): Promise<{ id: number; did: string; ext: string }> {
  const current = await queryOne('SELECT id, ext, DID FROM DIDs WHERE id = ?', [id], 'pbx');
  if (!current) throw new ProvisioningError(404, `DID ${id} not found`);
  await execute('DELETE FROM DIDs WHERE id = ?', [id], 'pbx');
  return { id, did: str(current.DID), ext: str(current.ext) };
}
