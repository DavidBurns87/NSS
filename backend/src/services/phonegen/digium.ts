/**
 * Digium D series (D40, D50, D62, D65, D70...): res_digium_phone profiles.
 *
 *   /var/lib/asterisk/phoneprov/phone_<line 1 ext>.cfg   the phone and its lines
 *   /etc/asterisk/res_digium_phone.conf                  gets an #include for the profile
 *
 * Ported from PhoneManager's EditAssocConfigs (digium branch).
 */

import type { GenResult, PhoneContext, VendorGenerator } from './types';
import { DIGIUM_ASSET_DIR, PHONEPROV_DIR, distinctLines, emptyResult, has, parseCallerId, primaryLine } from './util';

export function generateDigium(ctx: PhoneContext): GenResult {
  const result = emptyResult();
  const lines = distinctLines(ctx.lines);
  const first = primaryLine(lines);
  if (!first) return result;

  const macNc = ctx.mac.replace(/:/g, '');
  const model = ctx.code.toLowerCase();
  const logo = `${model}-${ctx.assetExists(`${DIGIUM_ASSET_DIR}/${model}-${first.cdr}.png`) ? first.cdr : 'logo'}`;
  const network = ctx.company && /remote/i.test(ctx.company.company) ? 'NSSExtInfo' : 'NSSInfo';

  let out = '';
  out += `[${macNc}](timeInfo,parkInfo,contactInfo,${network},globalRingtones,alertInfo,LCDNoDim,${logo})\n`;
  out += 'type=phone\n';
  out += `mac=${macNc}\n`;
  out += `firmware=${model}\n`;
  for (const f of ctx.features) {
    const on = f.value === 'on';
    if (has(f.feature, 'blf')) {
      if (on) out += `contact=${first.ext}.xml\nblf_items=${first.ext}.xml\n`;
    } else if (has(f.feature, 'otr')) {
      out += `record_own_calls=${on ? 'yes' : 'no'}\n`;
    } else if (has(f.feature, 'callwait')) {
      out += `call_waiting_tone=${on ? 'yes' : 'no'}\n`;
    } else if (has(f.feature, 'sendtovm')) {
      out += `send_to_vm=${on && first.mailbox !== '' ? 'yes' : 'no'}\n`;
    } else if (has(f.feature, 'missedcalls')) {
      out += `display_mc_notification=${on ? 'yes' : 'no'}\n`;
    } else if (has(f.feature, 'expansion')) {
      if (on) out += 'expansion_enabled=yes\n';
    }
  }
  out += `active_ringtone=${ctx.ringtone}\n`;
  for (const l of lines) out += `line=${l.ext}\n`;
  out += '\n';
  for (const l of lines) {
    const name = parseCallerId(l.callerid);
    // PhoneManager split on the first space: "Front Desk" -> Front / Desk.
    const m = /([^ ]+) ([^$]+)/i.exec(name.name);
    const firstName = m ? m[1] : name.name;
    const lastName = m ? m[2] : '';
    out += `[${l.ext}](digitmapInfo,contextInfo,registrationInfo)\n`;
    out += 'type=line\n';
    out += `first_name=${firstName}\n`;
    out += `last_name=${lastName}\n`;
    out += `line_label=${name.num}\n`;
    out += `mailbox=${l.mailbox}\n`;
    out += `secret=${l.secret}\n\n`;
  }

  const profile = `${PHONEPROV_DIR}/phone_${first.ext}.cfg`;
  result.files.push({ path: profile, content: out });
  result.includeAdd.push(profile);
  return result;
}

export const digiumGenerator: VendorGenerator = {
  id: 'digium',
  matches: (type) => /digium$/i.test(type),
  generate: generateDigium,
};
