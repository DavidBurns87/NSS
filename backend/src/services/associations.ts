/**
 * Associations: link an extension to a phone (and a line on it), and unlink it again. The work
 * PhoneManager's SubmitAssociation / DeleteAssociation do, with parameterized SQL and checks
 * PhoneManager leaves to its form (the extension is free, the line is free).
 *
 * A link is nss_conf.mac + nss_conf.line, plus the phone's `owner` / `owners` rows that show who
 * uses it. All MyISAM, so nothing rolls back: a failed link restores the phone row it had
 * changed. After either change PhoneManager's EditAssocConfigs rebuilds the phone's line config.
 */

import { getLogger } from '../core/logger';
import { nameFromCallerId } from '../db/manager/pbx';
import { execute, query, queryOne } from '../db/pool';
import { NO_MAC, normalizeMac, regeneratePhoneFiles, removeDigiumProfile } from './phonemgr-bridge';
import { ProvisioningError } from './provisioning';

const log = getLogger('services.associations');

const TEMPLATE_MAC = '00:00:00:00:00:00';
/** PhoneManager offers lines 1 to 4. */
export const MAX_LINE = 4;
const EXT_RE = /^[0-9]{1,11}$/;

type Row = Record<string, unknown>;
const str = (v: unknown): string => (v === undefined || v === null ? '' : String(v)).trim();
const isLinked = (mac: unknown): boolean => {
  const m = str(mac).toLowerCase();
  return m !== '' && m !== NO_MAC.toLowerCase();
};

export interface AssociationRow {
  ext: string;
  name: string;
  mac: string;
  line: number;
  type: string;
  description: string;
}

export interface AssociationOptions {
  /** Extensions with no phone yet. */
  extensions: { ext: string; name: string }[];
  phones: { mac: string; type: string; description: string; model: string; used_lines: { line: number; ext: string }[] }[];
  max_line: number;
}

export interface LinkInput {
  ext: string;
  mac: string;
  line: number;
}

export interface AssociationResult {
  ext: string;
  mac: string;
  /** On unlink: every extension that is no longer on the phone (more than one when line 1 goes). */
  unlinked?: string[];
  warnings: string[];
}

export function parseLinkInput(body: Row): LinkInput {
  const ext = str(body.ext);
  if (!EXT_RE.test(ext)) throw new ProvisioningError(400, 'Choose an extension');
  const mac = normalizeMac(body.mac);
  if (!mac || mac === TEMPLATE_MAC) throw new ProvisioningError(400, 'Choose a phone');
  const line = Number(body.line);
  if (!Number.isInteger(line) || line < 1 || line > MAX_LINE) throw new ProvisioningError(400, `Line must be 1 to ${MAX_LINE}`);
  return { ext, mac, line };
}

export async function listAssociations(): Promise<AssociationRow[]> {
  const rows = await query(
    `SELECT n.name, n.callerid, n.mac, n.line, n.description, p.type
       FROM nss_conf n LEFT JOIN phones p ON p.mac = n.mac
      WHERE n.mac IS NOT NULL AND n.mac <> '' AND n.mac <> ?
      ORDER BY n.mac, n.line, n.name`,
    [NO_MAC],
    'pbx',
  );
  return rows.map((r) => ({
    ext: str(r.name),
    name: nameFromCallerId(r.callerid, str(r.name)),
    mac: str(r.mac).toLowerCase(),
    line: Number(r.line) || 0,
    type: str(r.type),
    description: str(r.description),
  }));
}

export async function getAssociationOptions(): Promise<AssociationOptions> {
  const [free, phones, used] = await Promise.all([
    query("SELECT name, callerid FROM nss_conf WHERE mac IS NULL OR mac = '' OR mac = ? ORDER BY name", [NO_MAC], 'pbx'),
    query('SELECT mac, type, description, code FROM phones WHERE mac <> ? ORDER BY mac', [TEMPLATE_MAC], 'pbx'),
    query("SELECT name, mac, line FROM nss_conf WHERE mac IS NOT NULL AND mac <> '' AND mac <> ? ORDER BY line", [NO_MAC], 'pbx'),
  ]);
  const byMac = new Map<string, { line: number; ext: string }[]>();
  for (const u of used) {
    const k = str(u.mac).toLowerCase();
    byMac.set(k, [...(byMac.get(k) ?? []), { line: Number(u.line) || 0, ext: str(u.name) }]);
  }
  return {
    extensions: free.map((f) => ({ ext: str(f.name), name: nameFromCallerId(f.callerid, str(f.name)) })),
    phones: phones.map((p) => {
      const type = str(p.type);
      // Digium models are named in the code release: "D62-2_6_1" is a D62.
      const model = /digium/i.test(type) ? (/^([^-]+)-./.exec(str(p.code))?.[1] ?? '') : '';
      const mac = str(p.mac).toLowerCase();
      return { mac, type, description: str(p.description), model, used_lines: byMac.get(mac) ?? [] };
    }),
    max_line: MAX_LINE,
  };
}

async function rebuild(mac: string, warnings: string[]): Promise<void> {
  const files = await regeneratePhoneFiles(mac, { assocOnly: true });
  if (!files.ok && !files.skipped) warnings.push(files.message);
}

export async function linkExtension(input: LinkInput): Promise<AssociationResult> {
  const { ext, mac, line } = input;
  const ep = await queryOne('SELECT name, callerid, accountcode, mac, line FROM nss_conf WHERE name = ?', [ext], 'pbx');
  if (!ep) throw new ProvisioningError(404, `Extension ${ext} not found`);
  if (isLinked(ep.mac)) {
    throw new ProvisioningError(409, `Extension ${ext} is already linked to ${str(ep.mac)} (line ${Number(ep.line) || 0}); unlink it first`);
  }
  const phone = await queryOne('SELECT mac, description, owner, type FROM phones WHERE mac = ?', [mac], 'pbx');
  if (!phone) throw new ProvisioningError(404, `Phone ${mac} not found`);
  const taken = await queryOne('SELECT name FROM nss_conf WHERE mac = ? AND line = ?', [mac, line], 'pbx');
  if (taken) throw new ProvisioningError(409, `Line ${line} on ${mac} is already used by extension ${str(taken.name)}`);

  const owner = nameFromCallerId(ep.callerid, ext) || ext;
  const company = await queryOne('SELECT company FROM companys WHERE cdr = ?', [ep.accountcode], 'pbx');
  // The phone and its line show the company; a phone with no company keeps its own description.
  const description = str(company?.company) || str(phone.description);
  const first = str(phone.owner) === 'UNASSIGNED';

  try {
    if (first) {
      await execute('UPDATE phones SET description = ?, owner = ? WHERE mac = ?', [description, owner, mac], 'pbx');
    } else {
      // owners is keyed by MAC and name, so a second line for the same person is not repeated.
      await execute('INSERT IGNORE INTO owners (mac, owner) VALUES (?, ?)', [mac, owner], 'pbx');
    }
    await execute('UPDATE nss_conf SET mac = ?, description = ?, line = ? WHERE name = ?', [mac, description, line, ext], 'pbx');
  } catch (e) {
    // Put the phone back as it was, so a failed link leaves nothing behind.
    const undo = first
      ? execute('UPDATE phones SET description = ?, owner = ? WHERE mac = ?', [str(phone.description), 'UNASSIGNED', mac], 'pbx')
      : execute('DELETE FROM owners WHERE mac = ? AND owner = ?', [mac, owner], 'pbx');
    await undo.catch((err) => log.error('undo of link %s -> %s failed: %s', ext, mac, (err as Error).message));
    throw e;
  }
  const warnings: string[] = [];
  await rebuild(mac, warnings);
  return { ext, mac, warnings };
}

export async function unlinkExtension(extIn: string): Promise<AssociationResult> {
  const ext = str(extIn);
  if (!EXT_RE.test(ext)) throw new ProvisioningError(400, 'Invalid extension');
  const ep = await queryOne('SELECT name, callerid, mac, line FROM nss_conf WHERE name = ?', [ext], 'pbx');
  if (!ep) throw new ProvisioningError(404, `Extension ${ext} not found`);
  if (!isLinked(ep.mac)) throw new ProvisioningError(404, `Extension ${ext} is not linked to a phone`);
  const mac = str(ep.mac).toLowerCase();
  const phone = await queryOne('SELECT type FROM phones WHERE mac = ?', [mac], 'pbx');
  const owner = nameFromCallerId(ep.callerid, ext) || ext;

  let affected = [ext];
  if (Number(ep.line) === 1) {
    // Line 1 is the phone's primary line: unlinking it frees the whole phone, as PhoneManager does.
    affected = (await query('SELECT name FROM nss_conf WHERE mac = ?', [mac], 'pbx')).map((r) => str(r.name));
    await execute("UPDATE nss_conf SET mac = ?, description = '', line = 0 WHERE mac = ?", [NO_MAC, mac], 'pbx');
    await execute("UPDATE phones SET description = 'AVAILABLE', owner = 'UNASSIGNED' WHERE mac = ?", [mac], 'pbx');
    await execute('DELETE FROM owners WHERE mac = ?', [mac], 'pbx');
  } else {
    await execute("UPDATE nss_conf SET mac = ?, description = '', line = 0 WHERE name = ?", [NO_MAC, ext], 'pbx');
    await execute('DELETE FROM owners WHERE mac = ? AND owner = ?', [mac, owner], 'pbx');
  }

  const warnings: string[] = [];
  if (/digium/i.test(str(phone?.type))) {
    for (const e of affected) warnings.push(...(await removeDigiumProfile(e)).map((p) => `phone profile ${e}: ${p}`));
  }
  await rebuild(mac, warnings);
  return { ext, mac, unlinked: affected, warnings };
}
