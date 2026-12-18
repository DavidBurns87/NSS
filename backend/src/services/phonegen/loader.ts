/** Reads one phone's data from the PBX database into the context the generators work from. */

import * as fs from 'fs';
import { env } from '../../core/config';
import { query, queryOne } from '../../db/pool';
import type { CustomRingtone, PhoneContext, PhoneFeature, PhoneGenSettings, PhoneLine } from './types';
import { distinctLines, primaryLine } from './util';

export function loadSettings(): PhoneGenSettings {
  return {
    serverIp: env('PHONE_SERVER_IP', '').trim(),
    polycomAdminPassword: env('POLYCOM_ADMIN_PASSWORD', ''),
    polycomUserPassword: env('POLYCOM_USER_PASSWORD', ''),
  };
}

const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v));

/** The phone's context, or null when there is no such phone. `mac` must already be normalized. */
export async function loadContext(mac: string): Promise<PhoneContext | null> {
  const phone = await queryOne('SELECT type, code, GMT, ringtone FROM phones WHERE mac = ?', [mac], 'pbx');
  if (!phone) return null;
  // Same queries, same order, as PhoneManager used (no ORDER BY on features).
  const lineRows = await query('SELECT * FROM nss_conf WHERE mac = ? ORDER BY line', [mac], 'pbx');
  const lines: PhoneLine[] = lineRows.map((r) => ({
    line: Number(r.line),
    ext: str(r.name),
    callerid: str(r.callerid),
    secret: str(r.password),
    mailbox: str(r.mailboxes),
    cdr: str(r.accountcode),
  }));
  const featureRows = await query('SELECT feature, initval FROM features WHERE mac = ?', [mac], 'pbx');
  const features: PhoneFeature[] = featureRows.map((r) => ({ feature: str(r.feature), value: str(r.initval) }));

  const first = primaryLine(distinctLines(lines));
  const companyRow = first ? await queryOne('SELECT company, mcastport FROM companys WHERE cdr = ?', [first.cdr], 'pbx') : null;
  const ringRows = await query('SELECT mac, name, filename FROM customringtones', [], 'pbx');
  const customRingtones: CustomRingtone[] = ringRows.map((r) => ({ mac: str(r.mac), name: str(r.name), filename: str(r.filename) }));

  return {
    mac,
    type: str(phone.type),
    code: str(phone.code),
    gmt: Number(phone.GMT) || 0,
    ringtone: str(phone.ringtone),
    lines,
    features,
    company: companyRow ? { company: str(companyRow.company), mcastport: str(companyRow.mcastport) } : null,
    customRingtones,
    settings: loadSettings(),
    assetExists: (p) => fs.existsSync(p),
  };
}
