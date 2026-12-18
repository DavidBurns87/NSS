/**
 * Phone file generation: the shapes shared by every vendor generator.
 *
 * A generator is a pure function. It gets everything it needs in a PhoneContext (already read
 * from the database) and returns the files to write plus edits to res_digium_phone.conf. It never
 * touches the database or the disk, which is what lets the tests compare its output byte for byte
 * with what PhoneManager's PHP wrote.
 */

/** One row of nss_conf for the phone. */
export interface PhoneLine {
  line: number;
  /** SIP user / extension (nss_conf.name). */
  ext: string;
  /** Raw caller ID, `"Name" <number>`. */
  callerid: string;
  secret: string;
  /** nss_conf.mailboxes, e.g. `2001@default`, or ''. */
  mailbox: string;
  /** nss_conf.accountcode (the company's CDR number). */
  cdr: string;
}

export interface PhoneFeature {
  feature: string;
  /** features.initval: 'on' or 'off'. */
  value: string;
}

export interface CustomRingtone {
  mac: string;
  name: string;
  filename: string;
}

/** Site-wide values that come from the environment, never from source code. */
export interface PhoneGenSettings {
  /** PHONE_SERVER_IP: the PBX address the phones are pointed at. */
  serverIp: string;
  /** POLYCOM_ADMIN_PASSWORD / POLYCOM_USER_PASSWORD: the passwords set on Polycom handsets. */
  polycomAdminPassword: string;
  polycomUserPassword: string;
}

export interface PhoneContext {
  /** Lower-case, colon-separated. */
  mac: string;
  /** phones.type, e.g. digium, digiump, yealink, polycom. */
  type: string;
  /** phones.code: the firmware release, e.g. `D62-2_6_1`, `P320-12`, `3.2.7.ld`. */
  code: string;
  /** Hours from UTC (phones.GMT). */
  gmt: number;
  ringtone: string;
  /** nss_conf rows for this MAC in line order (duplicates kept, as the database has them). */
  lines: PhoneLine[];
  /** features rows for this MAC in the order the database returns them (duplicates kept). */
  features: PhoneFeature[];
  /** The company whose CDR number the first line carries, when there is one. */
  company: { company: string; mcastport: string } | null;
  /** Every row of customringtones (the D series writes them all to one shared file). */
  customRingtones: CustomRingtone[];
  settings: PhoneGenSettings;
  /** Does this file exist on the server? (Used to pick a per-company logo.) */
  assetExists: (path: string) => boolean;
}

export interface GeneratedFile {
  path: string;
  content: string;
}

export interface GenResult {
  files: GeneratedFile[];
  /** Phone profile files whose `#include` line must be present in res_digium_phone.conf. */
  includeAdd: string[];
  /** Extensions whose phone_<ext>.cfg and `#include` line must be removed. */
  dropProfiles: string[];
  /** Where phone_<ext>.cfg profiles live when not the standard directory (tests only). */
  profileDir?: string;
  /** Why part of the output was skipped (a setting is missing, say). The rest was still produced. */
  warnings: string[];
}

export type Generator = (ctx: PhoneContext) => GenResult;

export interface VendorGenerator {
  /** Name shown in messages and used in PHONEGEN_TS_TYPES, e.g. `digiump`. */
  id: string;
  /** Does this generator handle phones.type `type`? */
  matches: (type: string) => boolean;
  generate: Generator;
}
