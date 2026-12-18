/**
 * The generators against the files PhoneManager's PHP wrote for the same phones.
 *
 * test/fixtures/phonegen/scenarios.json describes 12 phones; expected.json holds every file the
 * PHP produced for them (capture.py regenerates it from PhoneManager). Each generator must
 * produce those files byte for byte.
 */

import * as fs from 'fs';
import * as path from 'path';
import { addInclude, dropInclude } from '../src/services/phonegen/includes';
import { generatorFor } from '../src/services/phonegen';
import type { PhoneContext } from '../src/services/phonegen/types';

const DIR = path.join(__dirname, 'fixtures', 'phonegen');
const scenarios = JSON.parse(fs.readFileSync(path.join(DIR, 'scenarios.json'), 'utf8')) as Scenario[];
const expected = JSON.parse(fs.readFileSync(path.join(DIR, 'expected.json'), 'utf8')) as Record<string, { mac: string; files: Record<string, string> }>;
const CONF = '/etc/asterisk/res_digium_phone.conf';

interface Scenario {
  id: string;
  mac: string;
  type: string;
  code: string;
  gmt: number;
  ringtone: string;
  companies: { cdr: number; company: string; mcastport: string }[];
  features: [string, string][];
  assets?: string[];
  customringtones?: { name: string; filename: string }[];
  lines: { line: number; ext: string; callerid: string; secret: string; mailbox: string; cdr: number }[];
}

function contextFor(sc: Scenario): PhoneContext {
  const cdr = String(sc.lines[0]?.cdr ?? '');
  const company = sc.companies.find((c) => String(c.cdr) === cdr);
  return {
    mac: sc.mac,
    type: sc.type,
    code: sc.code,
    gmt: sc.gmt,
    ringtone: sc.ringtone,
    lines: sc.lines.map((l) => ({ line: l.line, ext: l.ext, callerid: l.callerid, secret: l.secret, mailbox: l.mailbox, cdr: String(l.cdr) })),
    features: sc.features.map(([feature, value]) => ({ feature, value })),
    company: company ? { company: company.company, mcastport: company.mcastport } : null,
    customRingtones: (sc.customringtones ?? []).map((r) => ({ mac: sc.mac, name: r.name, filename: r.filename })),
    settings: { serverIp: '192.0.2.10', polycomAdminPassword: 'test-admin-password', polycomUserPassword: 'test-user-password' },
    assetExists: (p) => (sc.assets ?? []).includes(p),
  };
}

/** What the writer would leave on disk, starting from an empty server. */
function run(sc: Scenario): Record<string, string> {
  const gen = generatorFor(sc.type);
  if (!gen) throw new Error(`no generator for ${sc.type}`);
  const r = gen.generate(contextFor(sc));
  expect(r.warnings).toEqual([]);
  const files: Record<string, string> = {};
  for (const f of r.files) files[f.path] = f.content;
  let conf = '';
  for (const p of r.includeAdd) conf = addInclude(conf, p);
  for (const ext of r.dropProfiles) conf = dropInclude(conf, ext);
  if (conf !== '') files[CONF] = conf;
  return files;
}

describe('phone generators match PhoneManager byte for byte', () => {
  it('has a golden entry for every scenario', () => {
    expect(scenarios.length).toBeGreaterThanOrEqual(12);
    for (const sc of scenarios) expect(expected[sc.id]).toBeDefined();
  });

  for (const sc of scenarios) {
    it(sc.id, () => {
      const got = run(sc);
      const want = expected[sc.id].files;
      expect(Object.keys(got).sort()).toEqual(Object.keys(want).sort());
      for (const p of Object.keys(want)) expect({ path: p, content: got[p] }).toEqual({ path: p, content: want[p] });
    });
  }
});
