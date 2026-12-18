/**
 * Provisioning: input validation, the statements a create / update / delete issues (pool
 * mocked), cleanup after a failed create, and the PHP bridge's refusal of anything that is
 * not a MAC address.
 */

jest.mock('../src/db/pool', () => {
  const actual = jest.requireActual('../src/db/pool');
  return { ...actual, query: jest.fn(), queryOne: jest.fn(), execute: jest.fn(), withTransaction: jest.fn() };
});
jest.mock('../src/services/dialplan', () => ({
  subprocessRun: jest.fn(async () => ({ returncode: 0, stdout: '', stderr: '' })),
  SubprocessTimeoutError: class extends Error {},
}));
jest.mock('../src/services/phonemgr-bridge', () => {
  const actual = jest.requireActual('../src/services/phonemgr-bridge');
  return {
    ...actual,
    regeneratePhoneFiles: jest.fn(async () => ({ ok: true, skipped: false, message: 'ok' })),
    removeDigiumProfile: jest.fn(async () => []),
  };
});

import * as pool from '../src/db/pool';
import { setLogLevel } from '../src/core/logger';
import * as prov from '../src/services/provisioning';
import * as bridge from '../src/services/phonemgr-bridge';
import { ProvisioningController } from '../src/api/routes/provisioning.controller';
import { SECRET_MASK } from '../src/api/shared';

const q = pool.query as jest.Mock;
const q1 = pool.queryOne as jest.Mock;
const ex = pool.execute as jest.Mock;
const withTx = pool.withTransaction as jest.Mock;
const regen = bridge.regeneratePhoneFiles as jest.Mock;
const CONN = { tx: true };

type Handler = (params: unknown[]) => unknown;
/** Route queryOne by SQL text; unmatched reads return null. */
function routeOne(routes: [RegExp, Handler][]) {
  q1.mockImplementation(async (sql: string, params: unknown[]) => {
    for (const [re, h] of routes) if (re.test(sql)) return h(params);
    return null;
  });
}
const issued = () => ex.mock.calls.map((c) => String(c[0]).replace(/\s+/g, ' ').trim());

beforeAll(() => setLogLevel('ERROR'));
beforeEach(() => {
  jest.clearAllMocks();
  withTx.mockImplementation(async (fn: (c: unknown) => unknown) => fn(CONN));
  ex.mockResolvedValue({ affectedRows: 1 });
  q.mockResolvedValue([]);
  regen.mockResolvedValue({ ok: true, skipped: false, message: 'ok' });
});

const BODY = { ext: '2001', name: 'Alice Smith', dialplan: 'campus-ld', cdr: 12 };

describe('parseExtensionInput', () => {
  it('accepts a minimal body and fills the defaults', () => {
    const i = prov.parseExtensionInput(BODY, 'create');
    expect(i).toMatchObject({
      ext: '2001', name: 'Alice Smith', cid_number: '2001', secret: null, max_registrations: 1,
      directory: true, record: false, nat: false,
    });
    expect(i.voicemail).toMatchObject({ enabled: true, mailbox: '2001', password: null, opexten: 'XXXX' });
    expect(i.conference).toEqual({ enabled: false, pin: null });
  });

  it.each([
    [{ ...BODY, ext: '12' }, /3 or 4 digits/],
    [{ ...BODY, ext: '12345' }, /3 or 4 digits/],
    [{ ...BODY, ext: "20'01" }, /3 or 4 digits/],
    [{ ...BODY, name: '' }, /Name is required/],
    [{ ...BODY, name: 'A'.repeat(32) }, /at most 31/],
    [{ ...BODY, name: 'Al"ice' }, /quotes/],
    [{ ...BODY, name: 'Al<ice>' }, /quotes/],
    [{ ...BODY, dialplan: '' }, /Dialplan/],
    [{ ...BODY, dialplan: "x'; DROP" }, /Dialplan/],
    [{ ...BODY, cdr: 'abc' }, /CDR/],
    [{ ...BODY, max_registrations: 0 }, /1 to 10/],
    [{ ...BODY, cid_number: 'a b' }, /Caller ID number/],
    [{ ...BODY, voicemail: { mailbox: '12' } }, /Mailbox/],
    [{ ...BODY, voicemail: { password: 'ab' } }, /Voicemail PIN/],
    [{ ...BODY, conference: { enabled: true, pin: 'x' } }, /Conference PIN/],
    [{ ...BODY, gui_privs: { NOPE: true } }, /Unknown panel permission/],
  ])('rejects %j', (body, msg) => {
    expect(() => prov.parseExtensionInput(body, 'create')).toThrow(msg);
  });

  it('treats the mask as "leave unchanged" for the secret, voicemail PIN and conference PIN', () => {
    const i = prov.parseExtensionInput(
      { ...BODY, secret: SECRET_MASK, voicemail: { password: SECRET_MASK }, conference: { enabled: true, pin: SECRET_MASK } },
      'update',
      '2001',
    );
    expect(i.secret).toBeNull();
    expect(i.voicemail.password).toBeNull();
    expect(i.conference.pin).toBeNull();
  });

  it('refuses to change the extension on update', () => {
    expect(() => prov.parseExtensionInput({ ...BODY, ext: '2002' }, 'update', '2001')).toThrow(/cannot be changed/);
  });

  it('generates 8-character letter and digit secrets without look-alike characters', () => {
    for (let i = 0; i < 200; i++) expect(prov.generateSecret()).toMatch(/^[a-km-zA-HJ-NP-Z2-9]{8}$/);
  });

  it('ignores any secret in the request: it is never admin-editable', () => {
    expect(prov.parseExtensionInput({ ...BODY, secret: 'chosenByAdmin1' }, 'create').secret).toBeNull();
    expect(prov.parseExtensionInput({ ...BODY, secret: 'chosenByAdmin1' }, 'update', '2001').secret).toBeNull();
  });
});

describe('createExtension', () => {
  const input = () => prov.parseExtensionInput({ ...BODY, voicemail: { enabled: true, email: 'a@x.test' } }, 'create');

  it('writes the PJSIP rows in a transaction, then the NSS rows, with bound parameters only', async () => {
    routeOne([
      [/FROM companys WHERE cdr/, () => ({ cdr: 12, company: 'ACME' })],
      [/gui_privs WHERE extension = \?/, (p) => (p[0] === 'default' ? { extension: 'default' } : null)],
    ]);
    const r = await prov.createExtension(input());
    expect(r.ext).toBe('2001');
    const sql = issued();
    expect(sql[0]).toMatch(/^INSERT INTO ps_endpoints/);
    expect(sql[1]).toMatch(/^INSERT INTO ps_auths/);
    expect(sql[2]).toMatch(/^INSERT INTO ps_aors/);
    expect(sql.findIndex((s) => /^INSERT INTO nss_conf/.test(s))).toBeGreaterThan(2);
    expect(sql.some((s) => /^INSERT INTO voicemail_conf/.test(s))).toBe(true);
    expect(sql.some((s) => /^INSERT INTO phoneinfo\.prefs/.test(s))).toBe(true);
    // The first three run on the transaction connection, the rest on the pool.
    expect(ex.mock.calls[0][2]).toBe(CONN);
    expect(ex.mock.calls[3][2]).toBe('pbx');
    // No user value is ever pasted into the SQL text.
    for (const s of sql) expect(s).not.toMatch(/Alice|2001|campus-ld/);
    // Caller ID and generated secret are bound.
    expect(ex.mock.calls[0][1]).toContain('"Alice Smith" <2001>');
    expect(String(ex.mock.calls[1][1][1])).toMatch(/^[a-km-zA-HJ-NP-Z2-9]{8}$/);
    // 15 rings with voicemail.
    const prefs = ex.mock.calls.find((c) => /INSERT INTO phoneinfo\.prefs/.test(String(c[0])));
    expect(prefs?.[1]).toEqual(['2001', 15]);
  });

  it('copies the default panel permissions for a new extension', async () => {
    routeOne([
      [/FROM companys WHERE cdr/, () => ({ cdr: 12, company: 'ACME' })],
      [/gui_privs WHERE extension = \?/, (p) => (p[0] === 'default' ? { extension: 'default' } : null)],
    ]);
    await prov.createExtension(input());
    expect(issued().some((s) => /^INSERT INTO gui_privs \(extension, VM_email.*SELECT \?, VM_email.* WHERE extension = 'default'/.test(s))).toBe(true);
  });

  it('409s when the extension already exists, writing nothing', async () => {
    routeOne([
      [/FROM companys WHERE cdr/, () => ({ cdr: 12 })],
      [/FROM nss_conf WHERE name = \? UNION/, () => ({ x: 1 })],
    ]);
    await expect(prov.createExtension(input())).rejects.toMatchObject({ status: 409 });
    expect(ex).not.toHaveBeenCalled();
  });

  it('400s on an unknown company number', async () => {
    routeOne([]);
    await expect(prov.createExtension(input())).rejects.toMatchObject({ status: 400, message: expect.stringContaining('Unknown CDR') });
    expect(ex).not.toHaveBeenCalled();
  });

  it('removes the rows already written when a later statement fails', async () => {
    routeOne([[/FROM companys WHERE cdr/, () => ({ cdr: 12, company: 'ACME' })]]);
    ex.mockImplementation(async (sql: string) => {
      if (/^\s*INSERT INTO voicemail_conf/.test(sql)) throw new Error('disk full');
      return { affectedRows: 1 };
    });
    await expect(prov.createExtension(input())).rejects.toThrow('disk full');
    const sql = issued();
    for (const re of [/^DELETE FROM ps_endpoints/, /^DELETE FROM nss_conf/, /^DELETE FROM gui_privs/, /^DELETE FROM phoneinfo\.prefs/, /^DELETE FROM voicemail_conf/]) {
      expect(sql.some((s) => re.test(s))).toBe(true);
    }
  });

  it('does not delete a voicemail box that already existed when the create fails', async () => {
    routeOne([
      [/FROM companys WHERE cdr/, () => ({ cdr: 12 })],
      [/FROM voicemail_conf WHERE mailbox/, () => ({ x: 1 })],
    ]);
    ex.mockImplementation(async (sql: string) => {
      if (/^\s*UPDATE voicemail_conf/.test(sql)) throw new Error('boom');
      return { affectedRows: 1 };
    });
    await expect(prov.createExtension(input())).rejects.toThrow('boom');
    expect(issued().some((s) => /^DELETE FROM voicemail_conf/.test(s))).toBe(false);
  });
});

describe('updateExtension', () => {
  it('leaves the stored secret alone when none is posted and rebuilds the phone files', async () => {
    routeOne([
      [/SELECT mac FROM nss_conf/, () => ({ mac: 'AA:BB:CC:DD:EE:FF' })],
      [/FROM companys WHERE cdr/, () => ({ cdr: 12, company: 'ACME' })],
      [/gui_privs WHERE extension = \?/, () => ({ extension: '2001' })],
      [/FROM voicemail_conf WHERE mailbox/, () => ({ mailbox: '2001' })],
    ]);
    const r = await prov.updateExtension(prov.parseExtensionInput(BODY, 'update', '2001'));
    expect(issued().some((s) => /^UPDATE ps_auths/.test(s))).toBe(false);
    expect(regen).toHaveBeenCalledWith('aa:bb:cc:dd:ee:ff');
    expect(r.warnings).toEqual([]);
  });

  it('reports a phone-file failure as a warning, not an error', async () => {
    routeOne([
      [/SELECT mac FROM nss_conf/, () => ({ mac: 'AA:BB:CC:DD:EE:FF' })],
      [/FROM companys WHERE cdr/, () => ({ cdr: 12, company: 'ACME' })],
    ]);
    regen.mockResolvedValue({ ok: false, skipped: false, message: 'PHP not found' });
    const r = await prov.updateExtension(prov.parseExtensionInput(BODY, 'update', '2001'));
    expect(r.warnings).toContain('PHP not found');
  });

  it('404s for an unknown extension', async () => {
    routeOne([[/FROM companys WHERE cdr/, () => ({ cdr: 12 })]]);
    await expect(prov.updateExtension(prov.parseExtensionInput(BODY, 'update', '2001'))).rejects.toMatchObject({ status: 404 });
  });
});

describe('deleteExtension', () => {
  it('removes every row, frees the phone and tolerates a missing phoneinfo table', async () => {
    routeOne([[/SELECT mac, mailboxes FROM nss_conf/, () => ({ mac: 'aa:bb:cc:dd:ee:ff', mailboxes: '2001@default' })]]);
    ex.mockImplementation(async (sql: string) => {
      if (/phoneinfo\.findme/.test(sql)) throw Object.assign(new Error('no table'), { errno: 1146 });
      return { affectedRows: 1 };
    });
    const r = await prov.deleteExtension('2001');
    const sql = issued();
    expect(sql).toEqual(
      expect.arrayContaining([
        "UPDATE phones SET description = 'AVAILABLE', owner = 'UNASSIGNED' WHERE mac = ?",
        'DELETE FROM ps_endpoints WHERE id = ?',
        'DELETE FROM nss_conf WHERE name = ?',
        "UPDATE DIDs SET ext = '' WHERE ext = ?",
        'DELETE FROM phoneinfo.prefs WHERE phone = ?',
        'DELETE FROM phoneinfo.vmCIDs WHERE phone = ?',
      ]),
    );
    expect(regen).toHaveBeenCalledWith('aa:bb:cc:dd:ee:ff');
    expect(r.warnings).toEqual([]);
  });

  it('refuses an extension that is not 3 or 4 digits before touching the database', async () => {
    await expect(prov.deleteExtension("1' OR '1")).rejects.toMatchObject({ status: 400 });
    expect(q1).not.toHaveBeenCalled();
  });
});

describe('PhoneManager bridge', () => {
  const real = jest.requireActual('../src/services/phonemgr-bridge') as typeof bridge;

  it('normalizeMac accepts only a colon-separated MAC', () => {
    expect(real.normalizeMac('AA:BB:CC:DD:EE:FF')).toBe('aa:bb:cc:dd:ee:ff');
    for (const bad of ['aabbccddeeff', 'aa:bb:cc:dd:ee', "aa:bb:cc:dd:ee:ff'; rm -rf /", '', null, undefined, 5]) {
      expect(real.normalizeMac(bad as never)).toBeNull();
    }
  });

  it('skips when there is no phone, and runs nothing for a malformed MAC', async () => {
    const { subprocessRun } = jest.requireMock('../src/services/dialplan') as { subprocessRun: jest.Mock };
    expect(await real.regeneratePhoneFiles(null)).toMatchObject({ ok: true, skipped: true });
    expect(await real.regeneratePhoneFiles('XX:XX:XX:XX:XX:XX')).toMatchObject({ ok: true, skipped: true });
    expect(await real.regeneratePhoneFiles('not a mac')).toMatchObject({ skipped: true });
    expect(subprocessRun).not.toHaveBeenCalled();
  });

  it('reports a missing PhoneManager folder instead of throwing', async () => {
    process.env.PHONEMGR_DIR = '/nonexistent/phonemanager';
    const r = await real.regeneratePhoneFiles('aa:bb:cc:dd:ee:ff');
    expect(r.ok).toBe(false);
    expect(r.message).toContain('PHONEMGR_DIR');
    delete process.env.PHONEMGR_DIR;
  });
});

describe('ProvisioningController', () => {
  const ctl = new ProvisioningController();
  const req = (over: object) => ({ params: {}, body: {}, headers: {}, ...over }) as never;

  it('maps service errors to HTTP errors', async () => {
    routeOne([[/FROM companys WHERE cdr/, () => ({ cdr: 12 })], [/FROM nss_conf WHERE name = \? UNION/, () => ({ x: 1 })]]);
    await expect(ctl.createExtension(req({ body: BODY }))).rejects.toMatchObject({ status: 409 });
    await expect(ctl.createExtension(req({ body: { ...BODY, ext: 'x' } }))).rejects.toMatchObject({ status: 400 });
  });

  it('404s an unknown extension', async () => {
    q.mockResolvedValue([]);
    await expect(ctl.getExtension(req({ params: { ext: '9999' } }))).rejects.toMatchObject({ status: 404 });
  });

  it('returns the SIP secret for display but never the voicemail PIN or conference PIN', async () => {
    q.mockImplementation(async (sql: string) => {
      if (/FROM nss_conf n/.test(sql))
        return [{ name: '2001', callerid: '"Alice Smith" <2001>', accountcode: '12', priv: 'campus-ld', mac: 'XX:XX:XX:XX:XX:XX', line: 0, ringgroup: 'disabled', directory: 'yes', record: 'no', mailboxes: '2001@default', max_contacts: 1, company: 'ACME' }];
      return [];
    });
    routeOne([
      [/FROM ps_endpoints/, () => ({ force_rport: 'no', mailboxes: '2001@default' })],
      [/FROM ps_auths/, () => ({ password: 'TopSecret123' })],
      [/FROM voicemail_conf/, () => ({ password: '4321', email: 'a@x.test', pager: '', opexten: 'XXXX', attach: 'yes' })],
      [/FROM meetme_conf/, () => ({ pin: '9999' })],
    ]);
    const res = (await ctl.getExtension(req({ params: { ext: '2001' } }))) as { data: prov.ExtensionDetail };
    const text = JSON.stringify(res);
    for (const secret of ['4321', '9999']) expect(text).not.toContain(secret);
    expect(res.data).toMatchObject({ name: 'Alice Smith', mac: null, has_secret: true, secret: 'TopSecret123' });
    expect(res.data.voicemail_settings.password).toBe(SECRET_MASK);
    expect(res.data.conference.pin).toBe(SECRET_MASK);
  });

  it('always offers the four standard dialplans, plus any other value already in use', async () => {
    q.mockImplementation(async (sql: string) => {
      if (/FROM companys/.test(sql)) return [{ cdr: 7, company: 'ACME' }];
      if (/DISTINCT priv/.test(sql)) return [{ priv: 'campus-ld' }, { priv: 'legacy-x' }];
      return [];
    });
    const res = (await ctl.getOptions()) as { data: prov.ProvisioningOptions };
    expect(res.data.dialplans.map((d) => d.value)).toEqual(['campus-intl', 'campus-ld', 'campus-local', 'campus', 'legacy-x']);
    expect(res.data.dialplans[1]).toEqual({ value: 'campus-ld', label: 'Long Distance' });
  });
});
