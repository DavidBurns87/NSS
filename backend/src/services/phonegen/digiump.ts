/**
 * Digium P series (P310, P315, P320...): an XML configuration per phone.
 *
 *   /var/lib/asterisk/phoneprov/phone_<primary ext>.cfg    names the phone, its XML and its lines
 *   /var/lib/asterisk/digium_phones/digium_<mac>.xml       settings, accounts, softkeys, firmware
 *   /etc/asterisk/res_digium_phone.conf                    gets an #include for the profile
 *
 * The first line is the primary line: it names the profile and supplies the contacts, BLF, status
 * and parking settings. Every line gets its own <account>. Later lines have no profile of their
 * own, so any left over from an older version are removed.
 *
 * Ported from PhoneManager's EditAssocConfigs (digiump branch, with the second-line fix).
 */

import type { GenResult, PhoneContext, VendorGenerator } from './types';
import { DIGIUM_ASSET_DIR, DIGIUM_PHONES_DIR, PHONEPROV_DIR, distinctLines, emptyResult, has, parseCallerId } from './util';

const FILES_PORT = 51695;

export function generateDigiumP(ctx: PhoneContext): GenResult {
  const result = emptyResult();
  const lines = distinctLines(ctx.lines);
  const primary = lines[0];
  if (!primary) return result;

  const ip = ctx.settings.serverIp;
  if (!ip) {
    result.warnings.push('PHONE_SERVER_IP is not set in .env, so the P series configuration was not written.');
    return result;
  }

  const macNc = ctx.mac.replace(/:/g, '');
  const sip = primary.ext;
  const secret = primary.secret;
  const mcastPort = ctx.company?.mcastport ?? '';
  const parsed = /(P[0-9]+)-([^$]+)/i.exec(ctx.code);
  const model = parsed?.[1] ?? '';
  const codeVer = parsed?.[2] ?? '';
  // The logo name keeps ".png" only for the default, as PhoneManager wrote it.
  const logo = `${model}-${ctx.assetExists(`${DIGIUM_ASSET_DIR}/${model}-${primary.cdr}.png`) ? primary.cdr : 'logo.png'}`;
  const files = `http://${ip}:${FILES_PORT}/digium_phone_files`;

  let profile = `[${macNc}]\ntype=phone\nmac=${macNc}\nconfig_file=digium_${macNc}.xml\n`;
  for (const l of lines) profile += `line=${l.ext}\n`;
  profile += '\n';
  profile += lines.map((l) => `[${l.ext}](contextInfo)\ntype=line\n`).join('\n');
  const profilePath = `${PHONEPROV_DIR}/phone_${sip}.cfg`;
  result.files.push({ path: profilePath, content: profile });
  result.includeAdd.push(profilePath);
  for (const l of lines.slice(1)) result.dropProfiles.push(l.ext);

  let x = '';
  x += '<?xml version="1.0" ?>\n<config>\n';
  x += `\t<setting id="config_server_url" value="sip:proxy@${ip}:5060;transport=udp" />\n`;
  x += '\t<multicastpage>\n';
  x += `\t\t<listener id="1" extension="" name="EmergencyPage" addr="224.0.2.60" port="${mcastPort}" priority="1" interrupt_calls="1" />\n`;
  x += '\t</multicastpage>\n';
  x += `\t<contacts url="${files}/global.xml" id="Alliance" />\n`;
  x += `\t<contacts url="${files}/CCI.xml" id="CCI" />\n`;
  x += `\t<contacts url="${files}/${sip}.xml" id ="${sip}" />\n`;
  x += '\t<setting id="server_environment" value="DPMA" />\n';
  x += '\t<setting id="time_zone" value="America/Chicago" />\n';
  x += '\t<setting id="time_source" value="ntp" />\n';
  x += `\t<setting id="ntp_server" value="${ip}" />\n`;
  x += '\t<setting id="ntp_resync" value="3600" />\n';
  x += '\t<setting id="small_clock" value="1" />\n';
  x += '\t<setting id="blf_contact_group" value="BLF" />\n';
  x += '\t<smart_blf>\n';
  x += `\t\t<blf_items url="${files}/${sip}-BLF.xml" id="${sip}" />\n`;
  x += '\t</smart_blf>\n';
  x += `\t<setting id="logo_file" value="user" path="/user_image.png" url="${files}/${logo}" />\n`;
  x += '\t<setting id="parking_lot_extension" value="700" />\n';
  x += '\t<setting id="parking_lot_enable_blind_transfer" value="1" />\n';
  x += '\t<ringtones>\n\t\t<alerts>\n';
  x += '\t\t\t<alert alert_info="alert-autoanswer" ringtone_id="" ring_type="answer" />\n';
  x += '\t\t</alerts>\n\t</ringtones>\n';

  let missedCalls = false;
  for (const f of ctx.features) {
    const on = f.value === 'on';
    if (has(f.feature, 'missedcalls')) {
      if (on) missedCalls = true;
      x += `\t\t<setting id="display_mc_notification" value="${on ? 1 : 0}" />\n`;
    } else if (has(f.feature, 'dimbacklight')) {
      x += `\t\t<setting id="dim_backlight" value="${on ? 1 : 0}" />\n`;
    } else if (has(f.feature, 'callwait')) {
      x += `\t\t<setting id="call_waiting_tone" value="${on ? 1 : 0}" />\n`;
    }
  }

  x += '\t<appconfig id="appscreen">\n\t\t<application id="status"/>\n\t\t<application id="parking"/>\n\t\t<auto_start/>\n\t</appconfig>\n';
  const account = `\t\t<account account_id="${sip}" username="${sip}" password="${secret}" appserver="dasp://${ip}/json" apiformat="json"/>\n`;
  x += '\t<appconfig id="status">\n' + account;
  x += '\t\t<send_dnd status="dnd"/>\n\t\t<send_dnd status="xa"/>\n\t\t<send_dnd status="away"/>\n';
  x += '\t\t<auto_start />\n\t\t<full_application />\n\t</appconfig>\n';
  x += '\t<appconfig id="parking">\n' + account + '\t\t<auto_start />\n\t</appconfig>\n';
  x += '\t<events>\n\t\t<event id="digium.parkingLot.parked" action="app"/>\n\t</events>\n';

  x += '\t<accounts>\n';
  lines.forEach((l, index) => {
    const name = parseCallerId(l.callerid).name;
    x += `\t\t<account index="${index}" status="1" register="1" account_id="${l.ext}" username="${l.ext}" authname="${l.ext}" password="${l.secret}" passcode="${l.secret}" line_label="${l.ext}" caller_id="${name}" dial_plan="**x.T2|*72|*73|0900|911|9911|933|[0-8]xxx.T3" visual_voicemail="1" voicemail="sip:0900@${ip}" needMwiSubscription="1" plar_number="" ring_type="normal" subscription_extension="auto_hint_${l.ext}" conflict="replace">\n`;
    x += '\t\t\t<setting id="parking_lot_extension" value="700" />\n';
    x += '\t\t\t<setting id="parking_lot_enable_blind_transfer" value="1" />\n';
    x += `\t\t\t<host_primary server="${ip}" port="5060" transport="udp" media_encryption="" reregister="120" retry="25" />\n`;
    x += '\t\t</account>\n';
  });
  x += '\t</accounts>\n';

  let key = 0;
  x += '\t<keymap>\n\t\t<state id="idle">\n\t\t\t<softkeys>\n';
  if (missedCalls) x += `\t\t\t\t<key id="${key++}" action="missed_or_call_log" />\n`;
  for (const [label, arg] of [
    ['_CONTACTS', 'contacts'],
    ['_STATUS', 'status'],
    ['_FORWARD', 'forward_calls'],
  ]) {
    x += `\t\t\t\t<key id="${key++}" action="show_application" label1="${label}">\n\t\t\t\t\t<arg>${arg}</arg>\n\t\t\t\t</key>\n`;
  }
  x += '\t\t\t</softkeys>\n\t\t</state>\n';
  x += '\t\t<state id="connected">\n\t\t\t<softkeys>\n';
  x += '\t\t\t\t<key id="0" action="conference" />\n\t\t\t\t<key id="1" action="park_call" />\n\t\t\t\t<key id="2" action="end_call" />\n';
  x += '\t\t\t</softkeys>\n\t\t</state>\n\t</keymap>\n';
  x += `\t<firmwares>\n\t\t<firmware model="${model}" version="${codeVer}" url="${files}/${codeVer}_${model}_firmware.eff" />\n\t</firmwares>\n`;
  x += '</config>\n';
  result.files.push({ path: `${DIGIUM_PHONES_DIR}/digium_${macNc}.xml`, content: x });
  return result;
}

export const digiumPGenerator: VendorGenerator = {
  id: 'digiump',
  matches: (type) => /digiump/i.test(type),
  generate: generateDigiumP,
};
