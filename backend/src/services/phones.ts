/**
 * Phones: create, edit and remove IP phones in the PBX database, the work PhoneManager's
 * SubmitPhone / DeletePhone do, with parameterized SQL and validated input.
 *
 * A phone is a row in `phones` (PK mac+type) plus one `features` row per feature checkbox.
 * The checkboxes offered for a phone type are the template rows in `features` whose mac is
 * 00:00:00:00:00:00; their labels come from `general` (type 'feature'). The type, code release
 * and ringtone lists also come from `general`. All of these are MyISAM, so nothing rolls back:
 * a failed CREATE removes the rows it had written, and every UPDATE statement is idempotent,
 * so saving again completes a partial save.
 *
 * The phone's config files are rebuilt by PhoneManager's own PHP (see phonemgr-bridge.ts).
 * Linking a phone to an extension (associations) is a separate step.
 */

import { getLogger } from '../core/logger';
import { execute, query, queryOne } from '../db/pool';
import { NO_MAC, normalizeMac, regeneratePhoneFiles, removeDigiumProfile, removeTftpFiles } from './phonemgr-bridge';
import { ProvisioningError } from './provisioning';

const log = getLogger('services.phones');

/** features rows with this MAC are the per-type templates, not phones. */
const TEMPLATE_MAC = '00:00:00:00:00:00';
const DEFAULT_RINGTONE = 'Digium';
const MAX_DESCRIPTION = 80; // phones.description is varchar(80)
const MAX_CODE = 30; //          phones.code is varchar(30)
const MAX_RINGTONE = 30; //      phones.ringtone is varchar(30)

const TYPE_RE = /^[A-Za-z0-9]{1,20}$/;
const CODE_RE = /^[A-Za-z0-9._-]{1,30}$/;
const RINGTONE_RE = /^[A-Za-z0-9 ._-]{1,30}$/;

export interface PhoneInput {
  mac: string;
  /** Only used on create: a phone's type cannot be changed. */
  type: string | null;
  description: string;
  code: string;
  /** GMT offset in hours, -12 to 13 in half-hour steps. */
  gmt: number;
  ringtone: string;
  /** Feature name -> on/off. Features not listed keep their current (or template) value. */
  features: Record<string, boolean>;
}

type Row = Record<string, unknown>;
const str = (v: unknown): string => (v === undefined || v === null ? '' : String(v)).trim();
const bad = (message: string): never => {
  throw new ProvisioningError(400, message);
};

export function parsePhoneInput(body: Row, mode: 'create' | 'update', pathMac?: string): PhoneInput {
  let mac: string;
  if (mode === 'create') {
    const m = normalizeMac(body.mac);
    if (!m) return bad('MAC address must be six hex pairs, like 00:15:65:aa:bb:cc');
    mac = m;
  } else {
    const m = normalizeMac(pathMac);
    if (!m) return bad('Invalid MAC address');
    if (body.mac !== undefined && body.mac !== null && normalizeMac(body.mac) !== m) bad('The MAC address cannot be changed');
    mac = m;
  }
  if (mac === TEMPLATE_MAC) bad('00:00:00:00:00:00 is reserved for the feature templates');

  let type: string | null = null;
  if (body.type !== undefined && body.type !== null && str(body.type) !== '') {
    type = str(body.type);
    if (!TYPE_RE.test(type)) bad('Invalid phone type');
  }
  if (mode === 'create' && !type) bad('Phone type is required');

  const description = str(body.description);
  if (description.length > MAX_DESCRIPTION) bad(`Description can be at most ${MAX_DESCRIPTION} characters`);
  if (/[\x00-\x1f]/.test(description)) bad('Description cannot contain control characters');

  const code = str(body.code);
  if (!CODE_RE.test(code) || code.length > MAX_CODE) bad('Choose a code release');

  const gmt = Number(body.gmt);
  if (body.gmt === undefined || body.gmt === null || str(body.gmt) === '' || !Number.isFinite(gmt) || gmt < -12 || gmt > 13 || (gmt * 2) % 1 !== 0) {
    bad('GMT offset must be between -12 and 13 in half-hour steps');
  }

  const ringtone = body.ringtone === undefined || body.ringtone === null || str(body.ringtone) === '' ? DEFAULT_RINGTONE : str(body.ringtone);
  if (!RINGTONE_RE.test(ringtone) || ringtone.length > MAX_RINGTONE) bad('Invalid ringtone');

  const features: Record<string, boolean> = {};
  if (body.features !== undefined && body.features !== null) {
    if (typeof body.features !== 'object' || Array.isArray(body.features)) return bad('features must be an object');
    for (const [k, v] of Object.entries(body.features as Row)) {
      if (!/^[A-Za-z0-9_]{1,16}$/.test(k)) bad(`Invalid feature name: ${k}`);
      if (typeof v !== 'boolean') bad(`Feature ${k} must be true or false`);
      features[k] = v as boolean;
    }
  }
  return { mac, type, description, code, gmt, ringtone, features };
}

// ---------------------------------------------------------------------------
// Options: what the form offers
// ---------------------------------------------------------------------------

export interface FeatureTemplate {
  feature: string;
  label: string;
  init: boolean;
}

export interface PhoneOptions {
  types: string[];
  /** Code releases per type, from general (type 'phone', attr 'code', value 'type:release'). */
  codes: Record<string, string[]>;
  ringtones: string[];
  /** The checkboxes per type, from the 00:00:00:00:00:00 template rows. */
  features: Record<string, FeatureTemplate[]>;
}

export async function getPhoneOptions(): Promise<PhoneOptions> {
  const [templates, general] = await Promise.all([
    query('SELECT type, feature, initval FROM features WHERE mac = ? ORDER BY type, feature', [TEMPLATE_MAC], 'pbx'),
    query(
      "SELECT type, attr, value FROM general WHERE (type = 'phone' AND attr = 'code') OR (type = 'ringtone' AND attr = 'name') OR type = 'feature' ORDER BY value",
      [],
      'pbx',
    ),
  ]);

  const labels = new Map<string, string>();
  const codes: Record<string, string[]> = {};
  const ringtones: string[] = [];
  for (const g of general) {
    const type = str(g.type);
    const attr = str(g.attr);
    const value = str(g.value);
    if (type === 'feature') {
      if (!labels.has(attr.toLowerCase())) labels.set(attr.toLowerCase(), value);
    } else if (type === 'phone') {
      const [mfg, release] = value.split(':');
      if (mfg && release) {
        const list = (codes[mfg] ??= []);
        if (!list.includes(release)) list.push(release);
      }
    } else if (type === 'ringtone' && value && !ringtones.includes(value)) {
      ringtones.push(value);
    }
  }

  // The template tables hold duplicate rows and differing capitalisation (DimBacklight and
  // DimBackLight): one checkbox per feature name, ignoring case.
  const features: Record<string, FeatureTemplate[]> = {};
  const seen = new Set<string>();
  for (const t of templates) {
    const type = str(t.type);
    const feature = str(t.feature);
    const key = `${type}\u0000${feature.toLowerCase()}`;
    if (!type || !feature || seen.has(key)) continue;
    seen.add(key);
    (features[type] ??= []).push({ feature, label: labels.get(feature.toLowerCase()) ?? feature, init: str(t.initval) === 'on' });
  }
  return { types: Object.keys(features), codes, ringtones, features };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export interface PhoneSummary {
  mac: string;
  type: string;
  owner: string;
  /** Further users when a phone has several lines (the `owners` table). */
  extra_owners: string[];
  description: string;
  code: string;
  gmt: number | null;
  /** Extensions linked to this phone (nss_conf.mac), with their line. */
  extensions: { ext: string; line: number }[];
}

export interface PhoneDetail extends PhoneSummary {
  ringtone: string;
  features: Record<string, boolean>;
  custom_ringtones: string[];
}

function summaryOf(r: Row): PhoneSummary {
  return {
    mac: str(r.mac),
    type: str(r.type),
    owner: str(r.owner),
    extra_owners: [],
    description: str(r.description),
    code: str(r.code),
    gmt: r.GMT === null || r.GMT === undefined ? null : Number(r.GMT),
    extensions: [],
  };
}

export async function listPhones(): Promise<PhoneSummary[]> {
  const [phones, owners, exts] = await Promise.all([
    query('SELECT mac, description, owner, type, code, GMT FROM phones WHERE mac <> ? ORDER BY mac', [TEMPLATE_MAC], 'pbx'),
    query('SELECT mac, owner FROM owners ORDER BY owner', [], 'pbx'),
    query('SELECT name, mac, line FROM nss_conf WHERE mac <> ? AND mac <> \'\' ORDER BY line, name', [NO_MAC], 'pbx'),
  ]);
  const byMac = new Map<string, PhoneSummary>();
  for (const p of phones) byMac.set(str(p.mac).toLowerCase(), summaryOf(p));
  for (const o of owners) byMac.get(str(o.mac).toLowerCase())?.extra_owners.push(str(o.owner));
  for (const e of exts) byMac.get(str(e.mac).toLowerCase())?.extensions.push({ ext: str(e.name), line: Number(e.line) || 0 });
  return [...byMac.values()];
}

export async function getPhone(macIn: string): Promise<PhoneDetail | null> {
  const mac = normalizeMac(macIn);
  if (!mac || mac === TEMPLATE_MAC) return null;
  const row = await queryOne('SELECT mac, description, owner, type, code, GMT, ringtone FROM phones WHERE mac = ?', [mac], 'pbx');
  if (!row) return null;
  const [owners, exts, rows, custom, options] = await Promise.all([
    query('SELECT owner FROM owners WHERE mac = ? ORDER BY owner', [mac], 'pbx'),
    query('SELECT name, line FROM nss_conf WHERE mac = ? ORDER BY line, name', [mac], 'pbx'),
    query('SELECT feature, initval FROM features WHERE mac = ?', [mac], 'pbx'),
    query('SELECT name FROM customringtones WHERE mac = ? ORDER BY name', [mac], 'pbx'),
    getPhoneOptions(),
  ]);
  const detail: PhoneDetail = {
    ...summaryOf(row),
    ringtone: str(row.ringtone) || DEFAULT_RINGTONE,
    features: {},
    custom_ringtones: custom.map((c) => str(c.name)),
  };
  detail.extra_owners = owners.map((o) => str(o.owner));
  detail.extensions = exts.map((e) => ({ ext: str(e.name), line: Number(e.line) || 0 }));
  const stored = new Map<string, boolean>();
  for (const f of rows) stored.set(str(f.feature).toLowerCase(), str(f.initval) === 'on');
  for (const t of options.features[detail.type] ?? []) detail.features[t.feature] = stored.get(t.feature.toLowerCase()) ?? t.init;
  return detail;
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

export interface PhoneResult {
  mac: string;
  warnings: string[];
}

/** Check the type, code release and ringtone against the lists the form offers. */
async function checkChoices(input: PhoneInput, type: string, current: { code?: string; ringtone?: string } = {}): Promise<FeatureTemplate[]> {
  const options = await getPhoneOptions();
  const template = options.features[type];
  if (!template) throw new ProvisioningError(400, `Unknown phone type: ${type}`);
  // A phone keeps working with a release or ringtone that has since left the lists.
  if (!(options.codes[type] ?? []).includes(input.code) && input.code !== current.code) {
    throw new ProvisioningError(400, `Code release ${input.code} is not available for ${type} phones`);
  }
  if (!options.ringtones.includes(input.ringtone) && input.ringtone !== current.ringtone) {
    const custom = await queryOne('SELECT name FROM customringtones WHERE mac = ? AND name = ?', [input.mac, input.ringtone], 'pbx');
    if (!custom) throw new ProvisioningError(400, `Unknown ringtone: ${input.ringtone}`);
  }
  for (const name of Object.keys(input.features)) {
    if (!template.some((t) => t.feature.toLowerCase() === name.toLowerCase())) {
      throw new ProvisioningError(400, `${name} is not a feature of ${type} phones`);
    }
  }
  return template;
}

/** Replace the phone's features rows with one per template feature. */
async function writeFeatures(mac: string, type: string, template: FeatureTemplate[], input: PhoneInput, current: Map<string, boolean>): Promise<void> {
  await execute('DELETE FROM features WHERE mac = ?', [mac], 'pbx');
  for (const t of template) {
    const given = Object.entries(input.features).find(([k]) => k.toLowerCase() === t.feature.toLowerCase());
    const on = given ? given[1] : (current.get(t.feature.toLowerCase()) ?? t.init);
    await execute('INSERT INTO features (mac, type, feature, initval) VALUES (?, ?, ?, ?)', [mac, type, t.feature, on ? 'on' : 'off'], 'pbx');
  }
}

async function rebuild(mac: string, warnings: string[]): Promise<void> {
  const files = await regeneratePhoneFiles(mac);
  if (!files.ok && !files.skipped) warnings.push(files.message);
}

export async function createPhone(input: PhoneInput): Promise<PhoneResult> {
  const type = input.type as string;
  const mac = input.mac;
  if (await queryOne('SELECT mac FROM phones WHERE mac = ?', [mac], 'pbx')) {
    throw new ProvisioningError(409, `A phone with MAC ${mac} already exists`);
  }
  const template = await checkChoices(input, type);
  try {
    await execute(
      "INSERT INTO phones (mac, description, owner, type, code, GMT, ringtone) VALUES (?, ?, 'UNASSIGNED', ?, ?, ?, ?)",
      [mac, input.description, type, input.code, input.gmt, input.ringtone],
      'pbx',
    );
    await writeFeatures(mac, type, template, input, new Map());
  } catch (e) {
    // MyISAM cannot roll back: remove what was written so no half-created phone is left.
    for (const table of ['features', 'phones']) {
      await execute(`DELETE FROM ${table} WHERE mac = ?`, [mac], 'pbx').catch((err) => log.error(`cleanup of ${table} for ${mac} failed: ${(err as Error).message}`));
    }
    throw e;
  }
  const warnings: string[] = [];
  await rebuild(mac, warnings);
  return { mac, warnings };
}

export async function updatePhone(input: PhoneInput): Promise<PhoneResult> {
  const mac = input.mac;
  const row = await queryOne('SELECT type, code, ringtone FROM phones WHERE mac = ?', [mac], 'pbx');
  if (!row) throw new ProvisioningError(404, `Phone ${mac} not found`);
  const type = str(row.type);
  if (input.type && input.type !== type) throw new ProvisioningError(400, 'The phone type cannot be changed; delete the phone and add it again');
  const template = await checkChoices(input, type, { code: str(row.code), ringtone: str(row.ringtone) });
  const stored = new Map<string, boolean>();
  for (const f of await query('SELECT feature, initval FROM features WHERE mac = ?', [mac], 'pbx')) stored.set(str(f.feature).toLowerCase(), str(f.initval) === 'on');

  await execute('UPDATE phones SET description = ?, code = ?, GMT = ?, ringtone = ? WHERE mac = ?', [input.description, input.code, input.gmt, input.ringtone, mac], 'pbx');
  await writeFeatures(mac, type, template, input, stored);
  const warnings: string[] = [];
  await rebuild(mac, warnings);
  return { mac, warnings };
}

export async function deletePhone(macIn: string): Promise<PhoneResult> {
  const mac = normalizeMac(macIn);
  if (!mac || mac === TEMPLATE_MAC) throw new ProvisioningError(400, 'Invalid MAC address');
  const row = await queryOne('SELECT type FROM phones WHERE mac = ?', [mac], 'pbx');
  if (!row) throw new ProvisioningError(404, `Phone ${mac} not found`);
  const warnings: string[] = [];

  // Extensions on this phone go back to "no phone".
  const exts = (await query('SELECT name FROM nss_conf WHERE mac = ?', [mac], 'pbx')).map((e) => str(e.name));
  await execute("UPDATE nss_conf SET mac = ?, line = 0, description = '' WHERE mac = ?", [NO_MAC, mac], 'pbx');
  await execute('DELETE FROM features WHERE mac = ?', [mac], 'pbx');
  await execute('DELETE FROM owners WHERE mac = ?', [mac], 'pbx');
  await execute('DELETE FROM phones WHERE mac = ?', [mac], 'pbx');

  warnings.push(...(await removeTftpFiles(mac)).map((p) => `phone files: ${p}`));
  if (/digium/i.test(str(row.type))) {
    for (const ext of exts) warnings.push(...(await removeDigiumProfile(ext)).map((p) => `phone profile ${ext}: ${p}`));
  }
  return { mac, warnings };
}
