/**
 * My Settings: a user's own phone and voicemail preferences, ported from PhoneManager's
 * Settings page.
 *
 *   phoneinfo.prefs      rings (stored in seconds: 5 a ring), fwd, moh
 *   asterisk.oncall      on-call number (exten, number, '')
 *   asterisk.voicemail_conf   password, email, pager, attach, envelope, saycid, operator,
 *                             opexten, review, deletevoicemail
 *   phoneinfo.vmCIDs     extra caller IDs that reach the voicemail menu
 *   phoneinfo.findme / phoneinfo.features('findme')   Find me / Follow me list and switch
 *
 * Every write is for the caller's own extension, taken from their account. A field the
 * extension's gui_privs does not grant (SET_fwd, VM_email, ...) is left alone, however it was
 * asked for; admins are not held to those switches. The voicemail password is never sent back.
 */

import { HttpError } from '../api/http-error';
import { dbErrno, execute, query, queryOne } from '../db/pool';
import { getGuiPrivs, mailboxOf, ownExtension, voicemailContext, type GuiPriv } from './my-extension';

const ER_NO_SUCH_TABLE = 1146;
/** prefs.rings is seconds, 5 to a ring. */
const SECS_PER_RING = 5;
const MAX_RINGS = 20;
const NUMBER_RE = /^\d{3,15}$/;
const PASSWORD_RE = /^\d{4,10}$/;
const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;

export interface FindmeNumber {
  number: string;
  rings: number;
  order: number;
  active: boolean;
}

export interface MySettings {
  extension: string;
  mailbox: string;
  /** What this extension may change; every field outside it is shown read-only. */
  privileges: Record<GuiPriv, boolean>;
  phone: { rings: number; forward: string; oncall: string; oncall_available: boolean; moh: boolean };
  voicemail: {
    configured: boolean;
    has_password: boolean;
    email: string;
    pager: string;
    attach: boolean;
    envelope: boolean;
    saycid: boolean;
    operator: boolean;
    opexten: string;
    review: boolean;
    delete: boolean;
    caller_ids: string[];
  };
  findme: { enabled: boolean; numbers: FindmeNumber[] };
}

const yes = (v: unknown) => String(v) === 'yes';
const flag = (v: boolean) => (v ? 'yes' : 'no');

/**
 * A dialled number as the dialplan wants it: dashes dropped and, for the shapes PhoneManager
 * recognised (8 digits, 11 starting 9, 12 digits, or starting 90), the leading outside-line 9 removed.
 */
export function normalizeDialNumber(raw: string): string {
  let n = String(raw ?? '').replace(/-/g, '');
  if (n.length === 8 || (n.length === 11 && /^9/.test(n)) || n.length === 12 || /^90/.test(n)) n = n.replace(/^9/, '');
  return n;
}

function cleanNumber(raw: unknown, what: string, allowEmpty: boolean): string {
  const n = normalizeDialNumber(String(raw ?? '').trim());
  if (n === '' && allowEmpty) return '';
  if (!NUMBER_RE.test(n)) throw new HttpError(400, `${what} must be 3 to 15 digits`);
  return n;
}

function cleanEmail(raw: unknown, what: string): string {
  const s = String(raw ?? '').trim();
  if (s === '') return '';
  if (s.length > 100 || !EMAIL_RE.test(s)) throw new HttpError(400, `${what} must be an email address`);
  return s;
}

function cleanInt(raw: unknown, what: string, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${what} must be a whole number from ${min} to ${max}`);
  return n;
}

async function readOnCall(ext: string): Promise<{ available: boolean; number: string }> {
  try {
    const row = await queryOne('SELECT * FROM oncall WHERE exten = ?', [ext], 'pbx');
    // The table is (exten, number, '') as PhoneManager wrote it: the number is the second column.
    return { available: true, number: row ? String(Object.values(row)[1] ?? '') : '' };
  } catch (e) {
    if (dbErrno(e) === ER_NO_SUCH_TABLE) return { available: false, number: '' };
    throw e;
  }
}

export async function getMySettings(role: string, extension: string | null): Promise<MySettings> {
  const ext = ownExtension(extension);
  const mailbox = await mailboxOf(ext);
  const privileges = await getGuiPrivs(ext);
  if (role === 'admin') for (const k of Object.keys(privileges) as GuiPriv[]) privileges[k] = true;

  const [prefs, oncall, vm, cids, findme, feature] = await Promise.all([
    queryOne('SELECT rings, fwd, moh FROM phoneinfo.prefs WHERE phone = ?', [ext], 'pbx'),
    readOnCall(ext),
    queryOne('SELECT * FROM voicemail_conf WHERE mailbox = ? AND context = ?', [mailbox, voicemailContext()], 'pbx'),
    query('SELECT CID FROM phoneinfo.vmCIDs WHERE phone = ? ORDER BY CID', [ext], 'pbx').catch(() => []),
    query('SELECT followme, rings, ordernum, active FROM phoneinfo.findme WHERE phone = ? ORDER BY ordernum', [ext], 'pbx').catch(() => []),
    queryOne('SELECT state FROM phoneinfo.features WHERE phone = ? AND feature = \'findme\'', [ext], 'pbx').catch(() => null),
  ]);

  return {
    extension: ext,
    mailbox,
    privileges,
    phone: {
      rings: Math.round((Number(prefs?.rings ?? 15) || 0) / SECS_PER_RING),
      forward: String(prefs?.fwd ?? ''),
      oncall: oncall.number,
      oncall_available: oncall.available,
      moh: prefs ? Number(prefs.moh) === 1 : true,
    },
    voicemail: {
      configured: !!vm,
      has_password: !!vm?.password,
      email: String(vm?.email ?? ''),
      pager: String(vm?.pager ?? ''),
      attach: yes(vm?.attach),
      envelope: yes(vm?.envelope),
      saycid: yes(vm?.saycid),
      operator: yes(vm?.operator),
      opexten: String(vm?.opexten ?? ''),
      review: yes(vm?.review),
      delete: yes(vm?.deletevoicemail),
      caller_ids: cids.map((r) => String(r.CID)),
    },
    // PhoneManager stored the switch inverted: state 0 is on, and no row means off.
    findme: {
      enabled: feature ? Number(feature.state) === 0 : false,
      numbers: findme.map((r) => ({
        number: String(r.followme),
        rings: Number(r.rings) || 3,
        order: Number(r.ordernum) || 0,
        active: Number(r.active) === 1,
      })),
    },
  };
}

// ---------------------------------------------------------------------------
// Update
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const has = (o: Obj | undefined, k: string): boolean => !!o && Object.prototype.hasOwnProperty.call(o, k) && o[k] !== undefined;

export interface UpdateResult {
  /** Names of the settings that were written, for the audit log. */
  changed: string[];
  password_changed: boolean;
}

/** Apply the parts of `body` the caller may change. Validates everything before writing anything. */
export async function updateMySettings(role: string, extension: string | null, body: unknown): Promise<UpdateResult> {
  if (!isObj(body)) throw new HttpError(400, 'Invalid request');
  const ext = ownExtension(extension);
  const mailbox = await mailboxOf(ext);
  const cur = await getMySettings(role, ext);
  const can = (p: GuiPriv) => cur.privileges[p];
  const phone = isObj(body.phone) ? body.phone : undefined;
  const vm = isObj(body.voicemail) ? body.voicemail : undefined;
  const fm = isObj(body.findme) ? body.findme : undefined;

  // ---- validate ----
  const prefs: { rings?: number; fwd?: string; moh?: number } = {};
  if (has(phone, 'rings') && can('SET_rings')) {
    // 99 seconds means "never to voicemail" and shows as 20 rings: only a real change rewrites it.
    if (Number(phone!.rings) !== cur.phone.rings) prefs.rings = cleanInt(phone!.rings, 'Rings', 1, MAX_RINGS) * SECS_PER_RING;
  }
  if (has(phone, 'forward') && can('SET_fwd')) prefs.fwd = cleanNumber(phone!.forward, 'The forwarding number', true);
  if (has(phone, 'moh') && can('SET_moh')) prefs.moh = phone!.moh ? 1 : 0;
  const oncall = has(phone, 'oncall') && cur.phone.oncall_available ? cleanNumber(phone!.oncall, 'The on-call number', true) : null;

  const vmSet: Record<string, string> = {};
  let passwordChanged = false;
  if (has(vm, 'password') && String(vm!.password) !== '') {
    const pw = String(vm!.password);
    if (!PASSWORD_RE.test(pw)) throw new HttpError(400, 'The voicemail password must be 4 to 10 digits');
    vmSet.password = pw;
    passwordChanged = true;
  }
  if (has(vm, 'pager')) vmSet.pager = cleanEmail(vm!.pager, 'The pager address');
  if (has(vm, 'email') && can('VM_email')) vmSet.email = cleanEmail(vm!.email, 'The notification email');
  const flags: [string, string, GuiPriv][] = [
    ['attach', 'attach', 'VM_attach'],
    ['envelope', 'envelope', 'VM_envelope'],
    ['saycid', 'saycid', 'VM_saycid'],
    ['operator', 'operator', 'VM_operator'],
    ['review', 'review', 'VM_review'],
    ['delete', 'deletevoicemail', 'VM_delete'],
  ];
  for (const [key, col, priv] of flags) if (has(vm, key) && can(priv)) vmSet[col] = flag(!!vm![key]);
  if (has(vm, 'opexten') && can('VM_operator')) {
    const op = String(vm!.opexten ?? '').trim();
    if (op !== '' && !/^\d{1,4}$/.test(op)) throw new HttpError(400, 'The operator extension must be 1 to 4 digits');
    vmSet.opexten = op;
  }
  if (vmSet.operator === 'yes' && !(vmSet.opexten ?? cur.voicemail.opexten).match(/^\d{1,4}$/)) {
    throw new HttpError(400, 'Enter the operator extension to turn the operator option on');
  }
  if (Object.keys(vmSet).length && !cur.voicemail.configured) throw new HttpError(400, 'Your extension has no voicemail box to change');

  let callerIds: string[] | null = null;
  if (has(vm, 'caller_ids') && can('VM_vmcid')) {
    if (!Array.isArray(vm!.caller_ids)) throw new HttpError(400, 'Caller IDs must be a list');
    callerIds = [...new Set((vm!.caller_ids as unknown[]).map((c) => cleanNumber(c, 'A voicemail caller ID', false)))];
  }

  let findmeEnabled: boolean | null = null;
  let findmeNumbers: FindmeNumber[] | null = null;
  if (fm && can('SET_findme')) {
    if (has(fm, 'enabled')) findmeEnabled = !!fm.enabled;
    if (has(fm, 'numbers')) {
      if (!Array.isArray(fm.numbers)) throw new HttpError(400, 'Find me numbers must be a list');
      const seen = new Set<string>();
      findmeNumbers = (fm.numbers as unknown[]).map((raw, i) => {
        if (!isObj(raw)) throw new HttpError(400, 'Invalid Find me number');
        const number = cleanNumber(raw.number, 'A Find me number', false);
        if (seen.has(number)) throw new HttpError(400, `${number} is listed twice`);
        seen.add(number);
        return { number, rings: cleanInt(raw.rings ?? 3, 'Find me rings', 1, 20), order: i + 1, active: raw.active === undefined ? true : !!raw.active };
      });
    }
  }

  // ---- write ----
  const changed: string[] = [];
  const prefKeys = Object.keys(prefs) as (keyof typeof prefs)[];
  if (prefKeys.length) {
    const exists = await queryOne('SELECT phone FROM phoneinfo.prefs WHERE phone = ?', [ext], 'pbx');
    if (exists) {
      await execute(`UPDATE phoneinfo.prefs SET ${prefKeys.map((k) => `${k} = ?`).join(', ')} WHERE phone = ?`, [...prefKeys.map((k) => prefs[k]), ext], 'pbx');
    } else {
      await execute('INSERT INTO phoneinfo.prefs (phone, rings, fwd, moh) VALUES (?, ?, ?, ?)', [ext, prefs.rings ?? 15, prefs.fwd ?? '', prefs.moh ?? 1], 'pbx');
    }
    changed.push(...prefKeys.map((k) => `phone.${k}`));
  }
  if (oncall !== null && oncall !== cur.phone.oncall) {
    await execute('DELETE FROM oncall WHERE exten = ?', [ext], 'pbx');
    await execute('INSERT INTO oncall VALUES (?, ?, \'\')', [ext, oncall], 'pbx');
    changed.push('phone.oncall');
  }
  const vmCols = Object.keys(vmSet);
  if (vmCols.length) {
    // Column names are the fixed set above, never request text.
    await execute(
      `UPDATE voicemail_conf SET ${vmCols.map((c) => `\`${c}\` = ?`).join(', ')} WHERE mailbox = ? AND context = ?`,
      [...vmCols.map((c) => vmSet[c]), mailbox, voicemailContext()],
      'pbx',
    );
    changed.push(...vmCols.filter((c) => c !== 'password').map((c) => `voicemail.${c}`));
  }
  if (callerIds) {
    const have = new Set(cur.voicemail.caller_ids);
    const want = new Set(callerIds);
    for (const c of have) if (!want.has(c)) await execute('DELETE FROM phoneinfo.vmCIDs WHERE phone = ? AND CID = ?', [ext, c], 'pbx');
    for (const c of want) if (!have.has(c)) await execute('INSERT INTO phoneinfo.vmCIDs (phone, CID) VALUES (?, ?)', [ext, c], 'pbx');
    if (have.size !== want.size || [...want].some((c) => !have.has(c))) changed.push('voicemail.caller_ids');
  }
  if (findmeEnabled !== null && findmeEnabled !== cur.findme.enabled) {
    const state = findmeEnabled ? 0 : 1;
    const row = await queryOne('SELECT state FROM phoneinfo.features WHERE phone = ? AND feature = \'findme\'', [ext], 'pbx');
    if (row) await execute('UPDATE phoneinfo.features SET state = ? WHERE phone = ? AND feature = \'findme\'', [state, ext], 'pbx');
    else await execute('INSERT INTO phoneinfo.features (phone, feature, state) VALUES (?, \'findme\', ?)', [ext, state], 'pbx');
    changed.push('findme.enabled');
  }
  if (findmeNumbers) {
    const have = new Map(cur.findme.numbers.map((n) => [n.number, n]));
    const want = new Map(findmeNumbers.map((n) => [n.number, n]));
    let touched = false;
    for (const n of have.keys()) {
      if (want.has(n)) continue;
      await execute('DELETE FROM phoneinfo.findme WHERE phone = ? AND followme = ?', [ext, n], 'pbx');
      touched = true;
    }
    for (const n of findmeNumbers) {
      const old = have.get(n.number);
      if (!old) {
        await execute(
          'INSERT INTO phoneinfo.findme (phone, followme, active, ordernum, rings) VALUES (?, ?, ?, ?, ?)',
          [ext, n.number, n.active ? 1 : 0, n.order, n.rings],
          'pbx',
        );
        touched = true;
      } else if (old.rings !== n.rings || old.order !== n.order || old.active !== n.active) {
        await execute(
          'UPDATE phoneinfo.findme SET rings = ?, ordernum = ?, active = ? WHERE phone = ? AND followme = ?',
          [n.rings, n.order, n.active ? 1 : 0, ext, n.number],
          'pbx',
        );
        touched = true;
      }
    }
    if (touched) changed.push('findme.numbers');
  }
  if (passwordChanged) changed.push('voicemail.password');
  return { changed, password_changed: passwordChanged };
}
