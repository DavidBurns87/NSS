/**
 * Provisioning: create, edit and remove extensions (SIP users) in the PBX database, the work
 * PhoneManager's SubmitSIPUser / DeleteSIPUser do, with parameterized SQL and validated input.
 *
 * One extension is spread over several tables:
 *
 *   InnoDB  ps_endpoints, ps_auths, ps_aors            the PJSIP realtime objects
 *   MyISAM  nss_conf, voicemail_conf, gui_privs,       NSS settings, voicemail, panel
 *           meetme_conf, phoneinfo.prefs               permissions, conference PIN, ring prefs
 *
 * MyISAM cannot roll back. The PJSIP rows are written inside a transaction and the MyISAM rows
 * after them; a failed CREATE removes the MyISAM rows it had already written, so a half-created
 * extension is not left behind. An UPDATE that fails partway reports the error and leaves what
 * it had written (every statement is idempotent, so saving again completes it).
 *
 * Writes need the OpDesk DB user to have INSERT/UPDATE/DELETE on asterisk.* and on the
 * phoneinfo tables prefs, buddies, features, findme and vmCIDs.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { isMasked, SECRET_MASK } from '../api/shared';
import { getLogger } from '../core/logger';
import { nameFromCallerId } from '../db/manager/pbx';
import { dbErrno, execute, query, queryOne, withTransaction } from '../db/pool';
import type { Executor, Row } from '../db/pool';
import { NO_MAC, normalizeMac, regeneratePhoneFiles, removeDigiumProfile } from './phonemgr-bridge';
import type { BridgeResult } from './phonemgr-bridge';
import { subprocessRun } from './dialplan';

const log = getLogger('services.provisioning');

/** An input or state problem the caller should see as an HTTP status (400, 404, 409). */
export class ProvisioningError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ProvisioningError';
  }
}

const ER_NO_SUCH_TABLE = 1146;

/** The panel permissions in gui_privs (every column but `extension`). */
export const GUI_PRIVS = [
  'VM_email', 'VM_attach', 'VM_envelope', 'VM_saycid', 'VM_operator', 'VM_review', 'VM_delete', 'VM_vmcid',
  'SET_rings', 'SET_fwd', 'SET_moh', 'SET_findme',
  'TAB_voicemail', 'TAB_buddies', 'TAB_directory', 'TAB_reports', 'TAB_contacts',
] as const;

const VM_FLAGS = ['attach', 'saycid', 'operator', 'review', 'delete', 'nextaftercmd', 'forcename', 'forcegreetings'] as const;
type VmFlag = (typeof VM_FLAGS)[number];
/** voicemail_conf column for each flag (only `delete` differs). */
const VM_COLUMN: Record<VmFlag, string> = {
  attach: 'attach', saycid: 'saycid', operator: 'operator', review: 'review',
  delete: 'deletevoicemail', nextaftercmd: 'nextaftercmd', forcename: 'forcename', forcegreetings: 'forcegreetings',
};
const VM_FLAG_DEFAULT: Record<VmFlag, boolean> = {
  attach: true, saycid: true, operator: true, review: true, delete: true, nextaftercmd: true, forcename: true, forcegreetings: true,
};

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

export interface ExtensionInput {
  ext: string;
  name: string;
  /** Caller ID number; defaults to the extension. */
  cid_number: string;
  /** Always null from parsing: create generates one, update leaves the stored one. */
  secret: string | null;
  dialplan: string;
  cdr: number;
  max_registrations: number;
  directory: boolean;
  record: boolean;
  /** force_rport: the phone is behind NAT (a remote or "SOHO" phone). */
  nat: boolean;
  voicemail: {
    enabled: boolean;
    mailbox: string;
    password: string | null;
    email: string;
    pager: string;
    opexten: string;
    flags: Record<VmFlag, boolean>;
  };
  conference: { enabled: boolean; pin: string | null };
  /** Only the permissions present are changed; null = leave as is (create: copy the 'default' row). */
  gui_privs: Partial<Record<(typeof GUI_PRIVS)[number], boolean>> | null;
  /** Update only: reset the voicemail password to the extension and delete the messages. */
  reset_voicemail: boolean;
}

const EXT_RE = /^\d{3,4}$/; // phoneinfo.prefs.phone is varchar(4)
const MAILBOX_RE = /^\d{3,11}$/;
const DIALPLAN_RE = /^[A-Za-z0-9_-]{1,80}$/;
const VM_PASSWORD_RE = /^\d{3,12}$/;
const PIN_RE = /^\d{3,20}$/;
// Caller ID names go inside "..." in a varchar(40) column: "NAME" <1234> takes 9 characters.
const MAX_NAME = 31;

function isObject(x: unknown): x is Record<string, unknown> {
  return x !== null && typeof x === 'object' && !Array.isArray(x);
}

function str(x: unknown): string {
  return typeof x === 'string' ? x.trim() : x === null || x === undefined ? '' : String(x).trim();
}

function bool(x: unknown, fallback: boolean): boolean {
  if (typeof x === 'boolean') return x;
  if (typeof x === 'string') {
    const s = x.trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(s)) return true;
    if (['false', '0', 'no', 'off', ''].includes(s)) return false;
  }
  if (typeof x === 'number') return x !== 0;
  return fallback;
}

function bad(message: string): never {
  throw new ProvisioningError(400, message);
}

/** Validate a request body into an ExtensionInput. `ext` is the path parameter on update. */
export function parseExtensionInput(body: unknown, mode: 'create' | 'update', pathExt?: string): ExtensionInput {
  if (!isObject(body)) bad('Expected a JSON object');
  const ext = mode === 'update' ? str(pathExt) : str(body.ext);
  if (!EXT_RE.test(ext)) bad('Extension must be 3 or 4 digits');
  if (mode === 'update' && body.ext !== undefined && str(body.ext) !== ext) bad('The extension cannot be changed; create a new one instead');

  const name = str(body.name);
  if (!name) bad('Name is required');
  if (name.length > MAX_NAME) bad(`Name can be at most ${MAX_NAME} characters`);
  // Quotes and angle brackets would break the "Name" <number> caller ID form.
  if (/["<>\\\x00-\x1f]/.test(name)) bad('Name cannot contain quotes, angle brackets, backslashes or control characters');

  const cid = body.cid_number === undefined || body.cid_number === null || str(body.cid_number) === '' ? ext : str(body.cid_number);
  if (!/^[0-9+*#]{1,20}$/.test(cid)) bad('Caller ID number may contain only digits, +, * and #');

  // The SIP secret is never taken from the request: create generates one, update leaves it alone.
  const secret: string | null = null;

  const dialplan = str(body.dialplan);
  if (!DIALPLAN_RE.test(dialplan)) bad('Dialplan (privilege) is required');

  const cdr = Number(body.cdr);
  if (!Number.isInteger(cdr) || cdr < 0 || cdr > 32767) bad('CDR / company number must be a whole number');

  const max = body.max_registrations === undefined ? 1 : Number(body.max_registrations);
  if (!Number.isInteger(max) || max < 1 || max > 10) bad('Maximum registrations must be 1 to 10');

  const vmIn = isObject(body.voicemail) ? body.voicemail : {};
  const vmEnabled = bool(vmIn.enabled, true);
  const mailbox = str(vmIn.mailbox) || ext;
  if (!MAILBOX_RE.test(mailbox)) bad('Mailbox must be 3 to 11 digits');
  let vmPassword: string | null = null;
  if (vmIn.password !== undefined && vmIn.password !== null && str(vmIn.password) !== '' && !isMasked(vmIn.password)) {
    vmPassword = str(vmIn.password);
    if (!VM_PASSWORD_RE.test(vmPassword)) bad('Voicemail PIN must be 3 to 12 digits');
  }
  const email = str(vmIn.email);
  const pager = str(vmIn.pager);
  const opexten = str(vmIn.opexten) || 'XXXX';
  if (email.length > 50 || pager.length > 50) bad('Voicemail email and pager can be at most 50 characters');
  if (/[\r\n]/.test(email + pager)) bad('Voicemail email and pager must be one line');
  if (!/^[0-9X]{1,4}$/.test(opexten)) bad('Operator extension must be up to 4 digits');
  const flagsIn = isObject(vmIn.flags) ? vmIn.flags : {};
  const flags = {} as Record<VmFlag, boolean>;
  for (const f of VM_FLAGS) flags[f] = bool(flagsIn[f], VM_FLAG_DEFAULT[f]);

  const confIn = isObject(body.conference) ? body.conference : {};
  const confEnabled = bool(confIn.enabled, false);
  let pin: string | null = null;
  if (confIn.pin !== undefined && confIn.pin !== null && str(confIn.pin) !== '' && !isMasked(confIn.pin)) {
    pin = str(confIn.pin);
    if (!PIN_RE.test(pin)) bad('Conference PIN must be 3 to 20 digits');
  }

  let privs: ExtensionInput['gui_privs'] = null;
  if (isObject(body.gui_privs)) {
    privs = {};
    for (const [k, v] of Object.entries(body.gui_privs)) {
      if (!(GUI_PRIVS as readonly string[]).includes(k)) bad(`Unknown panel permission: ${k}`);
      privs[k as (typeof GUI_PRIVS)[number]] = bool(v, false);
    }
  }

  return {
    ext, name, cid_number: cid, secret, dialplan, cdr, max_registrations: max,
    directory: bool(body.directory, true), record: bool(body.record, false), nat: bool(body.nat, false),
    voicemail: { enabled: vmEnabled, mailbox, password: vmPassword, email, pager, opexten, flags },
    conference: { enabled: confEnabled, pin },
    gui_privs: privs,
    reset_voicemail: bool(body.reset_voicemail, false),
  };
}

/** A random SIP secret: 8 letters and digits, without look-alikes (no 0/O, 1/l/I). crypto.randomInt avoids modulo bias. */
export function generateSecret(): string {
  const alphabet = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 8; i++) out += alphabet[crypto.randomInt(0, alphabet.length)];
  return out;
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export interface ExtensionSummary {
  ext: string;
  name: string;
  cid_number: string;
  cdr: string | null;
  company: string | null;
  dialplan: string | null;
  mac: string | null;
  line: number;
  ringgroup: string | null;
  directory: boolean;
  record: boolean;
  voicemail: boolean;
  max_registrations: number | null;
  dids: string[];
}

function callerIdNumber(raw: unknown, fallback: string): string {
  const m = /<([^>]*)>/.exec(String(raw ?? ''));
  return m && m[1] ? m[1] : fallback;
}

function macOrNull(mac: unknown): string | null {
  const m = typeof mac === 'string' ? mac.trim() : '';
  return !m || m.toUpperCase() === NO_MAC ? null : m.toLowerCase();
}

export async function listExtensions(): Promise<ExtensionSummary[]> {
  const rows = await query(
    `SELECT n.name, n.callerid, n.accountcode, n.priv, n.mac, n.line, n.ringgroup, n.directory, n.record, n.mailboxes,
            a.max_contacts, c.company
       FROM nss_conf n
       LEFT JOIN ps_aors a ON a.id = n.name
       LEFT JOIN companys c ON c.cdr = n.accountcode
      ORDER BY n.name`,
    [],
    'pbx',
  );
  const didRows = await query('SELECT ext, DID FROM DIDs WHERE ext IS NOT NULL AND ext <> \'\' ORDER BY DID', [], 'pbx').catch(() => []);
  const dids = new Map<string, string[]>();
  for (const d of didRows) {
    const list = dids.get(String(d.ext)) ?? [];
    list.push(String(d.DID));
    dids.set(String(d.ext), list);
  }
  return rows.map((r) => {
    const ext = String(r.name);
    return {
      ext,
      name: nameFromCallerId(r.callerid, ext),
      cid_number: callerIdNumber(r.callerid, ext),
      cdr: r.accountcode === null || r.accountcode === undefined ? null : String(r.accountcode),
      company: r.company ?? null,
      dialplan: r.priv ?? null,
      mac: macOrNull(r.mac),
      line: Number(r.line) || 0,
      ringgroup: r.ringgroup && r.ringgroup !== 'disabled' ? String(r.ringgroup) : null,
      directory: r.directory === 'yes',
      record: r.record === 'yes',
      voicemail: !!r.mailboxes,
      max_registrations: r.max_contacts === null || r.max_contacts === undefined ? null : Number(r.max_contacts),
      dids: dids.get(ext) ?? [],
    };
  });
}

export interface ExtensionDetail extends ExtensionSummary {
  nat: boolean;
  has_secret: boolean;
  secret: string;
  voicemail_settings: {
    enabled: boolean;
    mailbox: string;
    password: string;
    email: string;
    pager: string;
    opexten: string;
    flags: Record<VmFlag, boolean>;
  };
  conference: { enabled: boolean; pin: string };
  gui_privs: Record<string, boolean>;
  ring_group_members: string[];
}

export async function getExtension(ext: string): Promise<ExtensionDetail | null> {
  if (!EXT_RE.test(ext)) return null;
  const summary = (await listExtensions()).find((e) => e.ext === ext);
  if (!summary) return null;
  const [ep, auth, vm, privs, conf, members] = await Promise.all([
    queryOne('SELECT force_rport, mailboxes FROM ps_endpoints WHERE id = ?', [ext], 'pbx'),
    queryOne('SELECT password FROM ps_auths WHERE id = ?', [ext], 'pbx'),
    queryOne('SELECT * FROM voicemail_conf WHERE mailbox = ? AND context = \'default\'', [ext], 'pbx'),
    queryOne('SELECT * FROM gui_privs WHERE extension = ?', [ext], 'pbx'),
    queryOne('SELECT pin FROM meetme_conf WHERE confno = ?', [ext], 'pbx'),
    query('SELECT member FROM ringgroups WHERE ringgroup = ? ORDER BY createdate', [ext], 'pbx').catch(() => []),
  ]);
  // The mailbox may differ from the extension: the endpoint says which one it uses.
  const mailbox = ep?.mailboxes ? String(ep.mailboxes).split('@')[0] : ext;
  const vmRow = vm ?? (mailbox !== ext ? await queryOne('SELECT * FROM voicemail_conf WHERE mailbox = ? AND context = \'default\'', [mailbox], 'pbx') : null);
  const flags = {} as Record<VmFlag, boolean>;
  for (const f of VM_FLAGS) flags[f] = vmRow ? vmRow[VM_COLUMN[f]] === 'yes' : VM_FLAG_DEFAULT[f];
  const guiPrivs: Record<string, boolean> = {};
  for (const k of GUI_PRIVS) guiPrivs[k] = privs ? String(privs[k]) === '1' : false;
  return {
    ...summary,
    nat: ep?.force_rport === 'yes',
    has_secret: !!auth?.password,
    // Shown read-only to admins (this endpoint is admin-only); it is never accepted back from a request.
    secret: auth?.password ? String(auth.password) : '',
    voicemail_settings: {
      enabled: !!ep?.mailboxes,
      mailbox,
      password: vmRow?.password ? SECRET_MASK : '',
      email: vmRow?.email ?? '',
      pager: vmRow?.pager ?? '',
      opexten: vmRow?.opexten ?? 'XXXX',
      flags,
    },
    conference: { enabled: !!conf, pin: conf?.pin ? SECRET_MASK : '' },
    gui_privs: guiPrivs,
    ring_group_members: members.map((m) => String(m.member)),
  };
}

export interface ProvisioningOptions {
  companies: { cdr: number; company: string }[];
  dialplans: { value: string; label: string }[];
  gui_privs: readonly string[];
}

/** The four outbound-calling levels PhoneManager offers (its DisplayEditor.php); Long Distance is its default. */
export const DIALPLANS: readonly { value: string; label: string }[] = [
  { value: 'campus-intl', label: 'International' },
  { value: 'campus-ld', label: 'Long Distance' },
  { value: 'campus-local', label: 'Local Area' },
  { value: 'campus', label: 'Campus' },
];
export const DEFAULT_DIALPLAN = 'campus-ld';

export async function getOptions(): Promise<ProvisioningOptions> {
  const [companies, dialplans] = await Promise.all([
    query('SELECT cdr, company FROM companys ORDER BY company', [], 'pbx'),
    query('SELECT DISTINCT priv FROM nss_conf WHERE priv IS NOT NULL AND priv <> \'\' ORDER BY priv', [], 'pbx'),
  ]);
  return {
    companies: companies.map((c) => ({ cdr: Number(c.cdr), company: String(c.company) })),
    // The standard four, plus any other value already in use so those extensions can still be edited.
    dialplans: [
      ...DIALPLANS,
      ...dialplans.map((d) => String(d.priv)).filter((v) => !DIALPLANS.some((x) => x.value === v)).map((v) => ({ value: v, label: v })),
    ],
    gui_privs: GUI_PRIVS,
  };
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

export interface ProvisioningResult {
  ext: string;
  /** Things the caller should tell the admin: file generation or reload problems. */
  warnings: string[];
  /** Only on create: the generated SIP secret, so the admin can read it out once. */
  secret?: string;
  files?: BridgeResult;
}

const ALLOW = 'g722;ulaw;gsm;ilbc';

async function requireCompany(cdr: number): Promise<void> {
  const row = await queryOne('SELECT cdr FROM companys WHERE cdr = ?', [cdr], 'pbx');
  if (!row) throw new ProvisioningError(400, `Unknown CDR / company number ${cdr}`);
}

async function ignoreMissingTable<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (e) {
    if (dbErrno(e) === ER_NO_SUCH_TABLE) return null;
    throw e;
  }
}

/** The MyISAM half of a save: nss_conf details, voicemail, panel permissions, conference, ring prefs. */
async function writeSettings(db: Executor, input: ExtensionInput, mode: 'create' | 'update', mailboxes: string | null): Promise<void> {
  const cid = `"${input.name}" <${input.cid_number}>`;
  const company = await queryOne('SELECT company FROM companys WHERE cdr = ?', [input.cdr], 'pbx');
  if (mode === 'create') {
    await execute(
      `INSERT INTO nss_conf (name, password, mailboxes, priv, callerid, ring, accountcode, directory, record)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      [input.ext, input.secret, mailboxes, input.dialplan, cid, String(input.cdr), input.directory ? 'yes' : 'no', input.record ? 'yes' : 'no'],
      db,
    );
  } else {
    await execute(
      `UPDATE nss_conf SET password = COALESCE(?, password), mailboxes = ?, priv = ?, callerid = ?, accountcode = ?,
              directory = ?, record = ? WHERE name = ?`,
      [input.secret, mailboxes, input.dialplan, cid, String(input.cdr), input.directory ? 'yes' : 'no', input.record ? 'yes' : 'no', input.ext],
      db,
    );
    // Same as PhoneManager: the company name follows the CDR number onto the phone record.
    if (company) {
      await execute('UPDATE nss_conf SET description = ? WHERE name = ?', [company.company, input.ext], db);
      const mac = await queryOne('SELECT mac FROM nss_conf WHERE name = ?', [input.ext], db);
      const m = macOrNull(mac?.mac);
      if (m) await execute('UPDATE phones SET description = ?, owner = ? WHERE mac = ?', [company.company, input.name, m], db);
    }
  }

  // Panel permissions
  const existing = await queryOne('SELECT extension FROM gui_privs WHERE extension = ?', [input.ext], db);
  if (!existing) {
    const def = await queryOne('SELECT extension FROM gui_privs WHERE extension = ?', ['default'], db);
    if (def) {
      const cols = GUI_PRIVS.join(', ');
      await execute(`INSERT INTO gui_privs (extension, ${cols}) SELECT ?, ${cols} FROM gui_privs WHERE extension = 'default'`, [input.ext], db);
    } else {
      await execute('INSERT INTO gui_privs (extension) VALUES (?)', [input.ext], db);
    }
  }
  const sets: string[] = [];
  const vals: (string | number)[] = [];
  for (const [k, v] of Object.entries(input.gui_privs ?? {})) {
    sets.push(`${k} = ?`);
    vals.push(v ? '1' : '0');
  }
  // The voicemail tab follows the voicemail setting.
  sets.push('TAB_voicemail = ?');
  vals.push(input.voicemail.enabled ? '1' : '0');
  await execute(`UPDATE gui_privs SET ${sets.join(', ')} WHERE extension = ?`, [...vals, input.ext], db);

  // Voicemail
  const vm = input.voicemail;
  if (vm.enabled) {
    const row = await queryOne('SELECT mailbox FROM voicemail_conf WHERE mailbox = ? AND context = \'default\'', [vm.mailbox], db);
    const flagCols = VM_FLAGS.map((f) => VM_COLUMN[f]);
    const flagVals = VM_FLAGS.map((f) => (vm.flags[f] ? 'yes' : 'no'));
    if (row) {
      const setPw = vm.password ? ', password = ?' : '';
      await execute(
        `UPDATE voicemail_conf SET fullname = ?, email = ?, pager = ?, opexten = ?, ${flagCols.map((c) => `${c} = ?`).join(', ')}${setPw}
          WHERE mailbox = ? AND context = 'default'`,
        [input.name, vm.email, vm.pager, vm.opexten, ...flagVals, ...(vm.password ? [vm.password] : []), vm.mailbox],
        db,
      );
    } else {
      await execute(
        `INSERT INTO voicemail_conf (mailbox, context, fullname, email, pager, opexten, ${flagCols.join(', ')}, password)
         VALUES (?, 'default', ?, ?, ?, ?, ${flagCols.map(() => '?').join(', ')}, ?)`,
        [vm.mailbox, input.name, vm.email, vm.pager, vm.opexten, ...flagVals, vm.password ?? vm.mailbox],
        db,
      );
    }
  } else if (mode === 'update') {
    await execute('DELETE FROM voicemail_conf WHERE mailbox = ? AND context = \'default\'', [vm.mailbox], db);
  }

  // Conference room
  if (input.conference.enabled) {
    const has = await queryOne('SELECT confno FROM meetme_conf WHERE confno = ?', [input.ext], db);
    if (has) {
      if (input.conference.pin) await execute('UPDATE meetme_conf SET pin = ? WHERE confno = ?', [input.conference.pin, input.ext], db);
    } else {
      await execute('INSERT INTO meetme_conf (confno, pin) VALUES (?, ?)', [input.ext, input.conference.pin], db);
    }
  } else {
    await execute('DELETE FROM meetme_conf WHERE confno = ?', [input.ext], db);
  }

  // Ring preferences (phoneinfo database): 15 rings with voicemail, 99 without
  const rings = vm.enabled ? 15 : 99;
  const pref = await queryOne('SELECT phone FROM phoneinfo.prefs WHERE phone = ?', [input.ext], db);
  if (pref) await execute('UPDATE phoneinfo.prefs SET rings = ? WHERE phone = ?', [rings, input.ext], db);
  else await execute('INSERT INTO phoneinfo.prefs (phone, rings, fwd, moh) VALUES (?, ?, \'\', 1)', [input.ext, rings], db);
}

async function pjsipReload(): Promise<string | null> {
  try {
    const r = await subprocessRun(['asterisk', '-rx', 'pjsip reload'], { timeout: 15 });
    return r.returncode === 0 ? null : `pjsip reload failed: ${(r.stderr || r.stdout).trim().slice(0, 200)}`;
  } catch (e) {
    return `pjsip reload failed: ${String(e).slice(0, 200)}`;
  }
}

export async function createExtension(input: ExtensionInput): Promise<ProvisioningResult> {
  const ext = input.ext;
  await requireCompany(input.cdr);
  const taken = await queryOne(
    'SELECT 1 AS x FROM nss_conf WHERE name = ? UNION SELECT 1 FROM ps_endpoints WHERE id = ? LIMIT 1',
    [ext, ext],
    'pbx',
  );
  if (taken) throw new ProvisioningError(409, `Extension ${ext} already exists`);
  const secret = input.secret ?? generateSecret();
  const withSecret: ExtensionInput = { ...input, secret };
  const mailboxes = input.voicemail.enabled ? `${input.voicemail.mailbox}@default` : null;
  const cid = `"${input.name}" <${input.cid_number}>`;
  const created = { nss: false, vm: false, gui: false, conf: false, prefs: false };
  const vmExisted = !!(await queryOne('SELECT 1 AS x FROM voicemail_conf WHERE mailbox = ? AND context = \'default\'', [input.voicemail.mailbox], 'pbx'));

  try {
    // PJSIP realtime objects first (InnoDB: rolled back with the transaction on a failure).
    await withTransaction(async (conn) => {
      await execute(
        `INSERT INTO ps_endpoints (id, aors, auth, callerid, disallow, allow, mailboxes, force_rport, accountcode, context,
                                   subscribe_context, direct_media, outbound_auth, transport, allow_subscribe, rtp_symmetric, rewrite_contact)
         VALUES (?, ?, ?, ?, 'all', ?, ?, ?, ?, 'localPHONES', 'autosipregs', 'no', ?, 'transport-udp', 'yes', 'yes', 'yes')`,
        [ext, ext, ext, cid, ALLOW, mailboxes, input.nat ? 'yes' : 'no', String(input.cdr), ext],
        conn,
      );
      await execute('INSERT INTO ps_auths (id, password, username, auth_type) VALUES (?, ?, ?, \'userpass\')', [ext, secret, ext], conn);
      await execute('INSERT INTO ps_aors (id, max_contacts, qualify_frequency, qualify_timeout) VALUES (?, ?, 5, 3)', [ext, input.max_registrations], conn);
    }, 'pbx');
    created.nss = true;
    await writeSettings('pbx', withSecret, 'create', mailboxes);
  } catch (e) {
    await rollbackCreate(ext, input, vmExisted, created);
    throw e;
  }
  log.info('Provisioning: extension %s created', ext);
  const warnings: string[] = [];
  const reload = await pjsipReload();
  if (reload) warnings.push(reload);
  return { ext, warnings, secret };
}

/** Undo a failed create: the PJSIP rows and whichever MyISAM rows were written. */
async function rollbackCreate(
  ext: string,
  input: ExtensionInput,
  vmExisted: boolean,
  created: { nss: boolean },
): Promise<void> {
  const steps: [string, (string | number)[]][] = [
    ['DELETE FROM ps_auths WHERE id = ?', [ext]],
    ['DELETE FROM ps_aors WHERE id = ?', [ext]],
    ['DELETE FROM ps_endpoints WHERE id = ?', [ext]],
  ];
  if (created.nss) {
    steps.push(
      ['DELETE FROM nss_conf WHERE name = ?', [ext]],
      ['DELETE FROM gui_privs WHERE extension = ?', [ext]],
      ['DELETE FROM meetme_conf WHERE confno = ?', [ext]],
      ['DELETE FROM phoneinfo.prefs WHERE phone = ?', [ext]],
    );
    if (!vmExisted) steps.push(['DELETE FROM voicemail_conf WHERE mailbox = ? AND context = \'default\'', [input.voicemail.mailbox]]);
  }
  for (const [sql, params] of steps) {
    await execute(sql, params, 'pbx').catch((err) => log.warning('Rollback of %s failed: %s', ext, err));
  }
}

export async function updateExtension(input: ExtensionInput): Promise<ProvisioningResult> {
  const ext = input.ext;
  await requireCompany(input.cdr);
  const current = await queryOne('SELECT mac FROM nss_conf WHERE name = ?', [ext], 'pbx');
  if (!current) throw new ProvisioningError(404, `Extension ${ext} not found`);
  const mailboxes = input.voicemail.enabled ? `${input.voicemail.mailbox}@default` : null;
  const cid = `"${input.name}" <${input.cid_number}>`;

  await withTransaction(async (conn) => {
    await execute(
      `UPDATE ps_endpoints SET callerid = ?, allow = ?, mailboxes = ?, force_rport = ?, accountcode = ? WHERE id = ?`,
      [cid, ALLOW, mailboxes, input.nat ? 'yes' : 'no', String(input.cdr), ext],
      conn,
    );
    if (input.secret) await execute('UPDATE ps_auths SET password = ? WHERE id = ?', [input.secret, ext], conn);
    await execute('UPDATE ps_aors SET max_contacts = ? WHERE id = ?', [input.max_registrations, ext], conn);
  }, 'pbx');

  await writeSettings('pbx', input, 'update', mailboxes);

  const warnings: string[] = [];
  if (input.reset_voicemail) {
    await execute('UPDATE voicemail_conf SET password = ? WHERE mailbox = ? AND context = \'default\'', [input.voicemail.mailbox, input.voicemail.mailbox], 'pbx');
    const dir = path.join('/var/spool/asterisk/voicemail/default', input.voicemail.mailbox);
    try {
      for (const f of await fs.promises.readdir(dir)) await fs.promises.rm(path.join(dir, f), { recursive: true, force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') warnings.push(`Voicemail messages were not removed: ${(e as Error).message}`);
    }
  }
  const reload = await pjsipReload();
  if (reload) warnings.push(reload);
  // The caller ID and secret end up in the phone's config files.
  const files = await regeneratePhoneFiles(normalizeMac(current.mac));
  if (!files.ok) warnings.push(files.message);
  log.info('Provisioning: extension %s updated', ext);
  return { ext, warnings, files };
}

/** phoneinfo tables PhoneManager clears for a deleted extension: [table, column]. */
const PHONEINFO_CLEANUP: [string, string][] = [
  ['prefs', 'phone'], ['buddies', 'user'], ['features', 'phone'], ['findme', 'phone'], ['vmCIDs', 'phone'],
];

export async function deleteExtension(ext: string): Promise<ProvisioningResult> {
  if (!EXT_RE.test(ext)) throw new ProvisioningError(400, 'Extension must be 3 or 4 digits');
  const row: Row | null = await queryOne('SELECT mac, mailboxes FROM nss_conf WHERE name = ?', [ext], 'pbx');
  if (!row) throw new ProvisioningError(404, `Extension ${ext} not found`);
  const mac = macOrNull(row.mac);
  const mailbox = row.mailboxes ? String(row.mailboxes).split('@')[0] : ext;
  const warnings: string[] = [];

  if (mac) {
    // The phone goes back into the pool of available phones.
    await execute('UPDATE owners SET owner = \'UNASSIGNED\' WHERE mac = ?', [mac], 'pbx');
    await execute('UPDATE phones SET description = \'AVAILABLE\', owner = \'UNASSIGNED\' WHERE mac = ?', [mac], 'pbx');
  }
  await withTransaction(async (conn) => {
    await execute('DELETE FROM ps_auths WHERE id = ?', [ext], conn);
    await execute('DELETE FROM ps_aors WHERE id = ?', [ext], conn);
    await execute('DELETE FROM ps_endpoints WHERE id = ?', [ext], conn);
  }, 'pbx');
  for (const [sql, params] of [
    ['DELETE FROM nss_conf WHERE name = ?', [ext]],
    ['DELETE FROM voicemail_conf WHERE mailbox = ? AND context = \'default\'', [mailbox]],
    ['DELETE FROM ringgroups WHERE ringgroup = ?', [ext]],
    ['UPDATE DIDs SET ext = \'\' WHERE ext = ?', [ext]],
    ['DELETE FROM gui_privs WHERE extension = ?', [ext]],
    ['DELETE FROM meetme_conf WHERE confno = ?', [ext]],
  ] as [string, string[]][]) {
    await execute(sql, params, 'pbx');
  }
  for (const [table, col] of PHONEINFO_CLEANUP) {
    await ignoreMissingTable(() => execute(`DELETE FROM phoneinfo.${table} WHERE ${col} = ?`, [ext], 'pbx'));
  }
  warnings.push(...(await removeDigiumProfile(ext)).map((p) => `Could not remove Digium profile: ${p}`));
  const reload = await pjsipReload();
  if (reload) warnings.push(reload);
  const files = await regeneratePhoneFiles(mac);
  if (!files.ok) warnings.push(files.message);
  log.info('Provisioning: extension %s deleted', ext);
  return { ext, warnings, files };
}
