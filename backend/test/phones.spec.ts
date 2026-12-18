/**
 * Phones: input validation, the option lists built from `general` and the feature templates,
 * the statements a create / update / delete issues (pool mocked), cleanup after a failed
 * create, and the /tftpboot clean-up matching only this phone's files.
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
    removeTftpFiles: jest.fn(async () => []),
  };
});

import * as fs from 'fs';
import * as pool from '../src/db/pool';
import { setLogLevel } from '../src/core/logger';
import * as phones from '../src/services/phones';
import * as bridge from '../src/services/phonemgr-bridge';
import { ProvisioningController } from '../src/api/routes/provisioning.controller';

const q = pool.query as jest.Mock;
const q1 = pool.queryOne as jest.Mock;
const ex = pool.execute as jest.Mock;
const regen = bridge.regeneratePhoneFiles as jest.Mock;
const rmTftp = bridge.removeTftpFiles as jest.Mock;
const rmDigium = bridge.removeDigiumProfile as jest.Mock;

const TEMPLATES = [
  { type: 'digium', feature: 'BLF', initval: 'on' },
  { type: 'digium', feature: 'BLF', initval: 'on' }, // the real table holds duplicates
  { type: 'digium', feature: 'OTR', initval: 'off' },
  { type: 'digium', feature: 'Ringtone', initval: 'on' },
  { type: 'digiump', feature: 'DimBacklight', initval: 'off' },
  { type: 'digiump', feature: 'DimBackLight', initval: 'off' }, // same feature, different case
  { type: 'polycom', feature: 'dnd', initval: 'on' },
];
const GENERAL = [
  { type: 'feature', attr: 'BLF', value: 'Busy Lamp Field (BLF) monitoring' },
  { type: 'feature', attr: 'OTR', value: 'One Touch Recording of calls' },
  { type: 'feature', attr: 'Ringtone', value: 'Modify phone ringtone' },
  { type: 'feature', attr: 'DimBacklight', value: 'Enable backlight dimming' },
  { type: 'feature', attr: 'dnd', value: 'Do Not Disturb' },
  { type: 'phone', attr: 'code', value: 'digium:D62' },
  { type: 'phone', attr: 'code', value: 'digium:D65' },
  { type: 'phone', attr: 'code', value: 'polycom:4.0.11.ld' },
  { type: 'ringtone', attr: 'name', value: 'Digium' },
  { type: 'ringtone', attr: 'name', value: 'Stooges Nyuk' },
  { type: 'forward', attr: 'huntsville', value: 'no' }, // not selected by the query; ignored if returned
];

/** Answer the options queries; other reads return what `extra` gives, else nothing. */
function route(extra: (sql: string, params: unknown[]) => unknown = () => []) {
  q.mockImplementation(async (sql: string, params: unknown[]) => {
    if (/FROM features WHERE mac = \? ORDER BY type/.test(sql)) return TEMPLATES;
    if (/FROM general/.test(sql)) return GENERAL;
    return extra(sql, params);
  });
}
const issued = () => ex.mock.calls.map((c) => String(c[0]).replace(/\s+/g, ' ').trim());

beforeAll(() => setLogLevel('ERROR'));
beforeEach(() => {
  jest.clearAllMocks();
  ex.mockResolvedValue({ affectedRows: 1 });
  q1.mockResolvedValue(null);
  route();
  regen.mockResolvedValue({ ok: true, skipped: false, message: 'ok' });
  rmTftp.mockResolvedValue([]);
  rmDigium.mockResolvedValue([]);
});

const BODY = { mac: '00:15:65:AA:BB:CC', type: 'digium', description: 'Front desk', code: 'D62', gmt: -6, ringtone: 'Digium', features: { BLF: true, OTR: false } };

describe('parsePhoneInput', () => {
  it('normalises the MAC to lower case and accepts the form values', () => {
    const i = phones.parsePhoneInput(BODY, 'create');
    expect(i).toMatchObject({ mac: '00:15:65:aa:bb:cc', type: 'digium', code: 'D62', gmt: -6, ringtone: 'Digium' });
  });

  it.each([
    [{ ...BODY, mac: '00:15:65:aa:bb' }, /MAC address/],
    [{ ...BODY, mac: '00-15-65-aa-bb-cc' }, /MAC address/],
    [{ ...BODY, mac: "00:15:65:aa:bb:c'" }, /MAC address/],
    [{ ...BODY, mac: '00:00:00:00:00:00' }, /reserved/],
    [{ ...BODY, type: '' }, /type is required/],
    [{ ...BODY, type: "dig'ium" }, /Invalid phone type/],
    [{ ...BODY, description: 'x'.repeat(81) }, /at most 80/],
    [{ ...BODY, description: 'a\nb' }, /control/],
    [{ ...BODY, code: '' }, /code release/],
    [{ ...BODY, code: "D62';--" }, /code release/],
    [{ ...BODY, gmt: 14 }, /GMT/],
    [{ ...BODY, gmt: -6.3 }, /GMT/],
    [{ ...BODY, gmt: 'abc' }, /GMT/],
    [{ ...BODY, gmt: undefined }, /GMT/],
    [{ ...BODY, ringtone: 'a=b\nc' }, /ringtone/],
    [{ ...BODY, features: { 'BLF; DROP': true } }, /feature name/],
    [{ ...BODY, features: { BLF: 'on' } }, /true or false/],
    [{ ...BODY, features: ['BLF'] }, /object/],
  ])('rejects %j', (body, re) => {
    expect(() => phones.parsePhoneInput(body as Record<string, unknown>, 'create')).toThrow(re);
  });

  it('accepts half-hour offsets and defaults the ringtone', () => {
    const i = phones.parsePhoneInput({ ...BODY, gmt: 5.5, ringtone: undefined }, 'create');
    expect(i.gmt).toBe(5.5);
    expect(i.ringtone).toBe('Digium');
  });

  it('on update takes the MAC from the path and refuses a different one in the body', () => {
    expect(phones.parsePhoneInput({ ...BODY, mac: undefined, type: undefined }, 'update', '00:15:65:AA:BB:CC').mac).toBe('00:15:65:aa:bb:cc');
    expect(() => phones.parsePhoneInput({ ...BODY, mac: '00:15:65:aa:bb:dd' }, 'update', '00:15:65:aa:bb:cc')).toThrow(/cannot be changed/);
    expect(() => phones.parsePhoneInput(BODY, 'update', 'nonsense')).toThrow(/Invalid MAC/);
  });
});

describe('getPhoneOptions', () => {
  it('builds one checkbox per feature, with labels from general and no case-variant duplicates', async () => {
    const o = await phones.getPhoneOptions();
    expect(o.types.sort()).toEqual(['digium', 'digiump', 'polycom']);
    expect(o.features.digium.map((f) => f.feature)).toEqual(['BLF', 'OTR', 'Ringtone']);
    expect(o.features.digium[0]).toEqual({ feature: 'BLF', label: 'Busy Lamp Field (BLF) monitoring', init: true });
    expect(o.features.digiump).toHaveLength(1);
    expect(o.features.digiump[0].label).toBe('Enable backlight dimming');
  });

  it('lists code releases per type and the ringtones', async () => {
    const o = await phones.getPhoneOptions();
    expect(o.codes).toEqual({ digium: ['D62', 'D65'], polycom: ['4.0.11.ld'] });
    expect(o.ringtones).toEqual(['Digium', 'Stooges Nyuk']);
  });
});

describe('createPhone', () => {
  it('inserts the phone then one features row per template feature, all with bound values', async () => {
    const res = await phones.createPhone(phones.parsePhoneInput(BODY, 'create'));
    expect(res).toEqual({ mac: '00:15:65:aa:bb:cc', warnings: [] });
    const sql = issued();
    expect(sql[0]).toMatch(/^INSERT INTO phones/);
    expect(ex.mock.calls[0][1]).toEqual(['00:15:65:aa:bb:cc', 'Front desk', 'digium', 'D62', -6, 'Digium']);
    expect(sql[1]).toMatch(/^DELETE FROM features WHERE mac = \?/);
    const features = ex.mock.calls.filter((c) => /INSERT INTO features/.test(String(c[0]))).map((c) => c[1].slice(2));
    // BLF on, OTR off (posted), Ringtone falls back to the template's "on".
    expect(features).toEqual([['BLF', 'on'], ['OTR', 'off'], ['Ringtone', 'on']]);
    for (const s of sql) expect(s).not.toMatch(/Front desk|00:15|D62/);
    expect(regen).toHaveBeenCalledWith('00:15:65:aa:bb:cc');
  });

  it('refuses a MAC that already exists', async () => {
    q1.mockResolvedValue({ mac: '00:15:65:aa:bb:cc' });
    await expect(phones.createPhone(phones.parsePhoneInput(BODY, 'create'))).rejects.toMatchObject({ status: 409 });
    expect(ex).not.toHaveBeenCalled();
  });

  it.each([
    [{ ...BODY, type: 'nokia' }, /Unknown phone type/],
    [{ ...BODY, code: 'D99' }, /not available for digium/],
    [{ ...BODY, ringtone: 'Nope' }, /Unknown ringtone/],
    [{ ...BODY, features: { dnd: true } }, /not a feature of digium/],
  ])('rejects %j before writing anything', async (body, re) => {
    await expect(phones.createPhone(phones.parsePhoneInput(body, 'create'))).rejects.toThrow(re);
    expect(ex).not.toHaveBeenCalled();
  });

  it('accepts a custom ringtone uploaded for this phone', async () => {
    q1.mockImplementation(async (sql: string) => (/FROM customringtones/.test(sql) ? { name: 'MyTone' } : null));
    await expect(phones.createPhone(phones.parsePhoneInput({ ...BODY, ringtone: 'MyTone' }, 'create'))).resolves.toBeDefined();
  });

  it('removes what it wrote when a statement fails', async () => {
    let n = 0;
    ex.mockImplementation(async () => {
      if (++n === 3) throw new Error('disk full');
      return { affectedRows: 1 };
    });
    await expect(phones.createPhone(phones.parsePhoneInput(BODY, 'create'))).rejects.toThrow('disk full');
    const sql = issued();
    expect(sql.slice(-2)).toEqual(['DELETE FROM features WHERE mac = ?', 'DELETE FROM phones WHERE mac = ?']);
    expect(regen).not.toHaveBeenCalled();
  });

  it('reports a phone-file failure as a warning, not an error', async () => {
    regen.mockResolvedValue({ ok: false, skipped: false, message: 'PHP not found' });
    const res = await phones.createPhone(phones.parsePhoneInput(BODY, 'create'));
    expect(res.warnings).toEqual(['PHP not found']);
  });
});

describe('updatePhone', () => {
  const existing = { type: 'digium', code: 'D62-2_6_1', ringtone: 'Digium' };

  it('keeps features not mentioned, and a code release that has left the list', async () => {
    q1.mockImplementation(async (sql: string) => (/FROM phones WHERE mac/.test(sql) ? existing : null));
    route((sql) => (/FROM features WHERE mac = \?$/.test(sql) ? [{ feature: 'BLF', initval: 'off' }, { feature: 'OTR', initval: 'on' }] : []));
    const input = phones.parsePhoneInput({ ...BODY, code: 'D62-2_6_1', type: undefined, features: { Ringtone: false } }, 'update', BODY.mac);
    await phones.updatePhone(input);
    expect(issued()[0]).toMatch(/^UPDATE phones SET description = \?, code = \?, GMT = \?, ringtone = \? WHERE mac = \?/);
    expect(ex.mock.calls[0][1]).toEqual(['Front desk', 'D62-2_6_1', -6, 'Digium', '00:15:65:aa:bb:cc']);
    const features = ex.mock.calls.filter((c) => /INSERT INTO features/.test(String(c[0]))).map((c) => c[1].slice(2));
    expect(features).toEqual([['BLF', 'off'], ['OTR', 'on'], ['Ringtone', 'off']]);
    expect(regen).toHaveBeenCalled();
  });

  it('is 404 for an unknown phone and refuses to change the type', async () => {
    await expect(phones.updatePhone(phones.parsePhoneInput({ ...BODY, type: undefined }, 'update', BODY.mac))).rejects.toMatchObject({ status: 404 });
    q1.mockResolvedValue(existing);
    await expect(phones.updatePhone(phones.parsePhoneInput({ ...BODY, type: 'polycom' }, 'update', BODY.mac))).rejects.toThrow(/cannot be changed/);
    expect(ex).not.toHaveBeenCalled();
  });
});

describe('deletePhone', () => {
  it('frees its extensions, removes its rows and files, and the Digium profiles', async () => {
    q1.mockResolvedValue({ type: 'digium' });
    route((sql) => (/FROM nss_conf WHERE mac = \?/.test(sql) ? [{ name: '2001' }, { name: '2002' }] : []));
    const res = await phones.deletePhone('00:15:65:AA:BB:CC');
    expect(res).toEqual({ mac: '00:15:65:aa:bb:cc', warnings: [] });
    const sql = issued();
    expect(sql[0]).toMatch(/^UPDATE nss_conf SET mac = \?, line = 0, description = '' WHERE mac = \?/);
    expect(ex.mock.calls[0][1]).toEqual(['XX:XX:XX:XX:XX:XX', '00:15:65:aa:bb:cc']);
    expect(sql.slice(1)).toEqual(['DELETE FROM features WHERE mac = ?', 'DELETE FROM owners WHERE mac = ?', 'DELETE FROM phones WHERE mac = ?']);
    expect(rmTftp).toHaveBeenCalledWith('00:15:65:aa:bb:cc');
    expect(rmDigium.mock.calls.map((c) => c[0])).toEqual(['2001', '2002']);
  });

  it('leaves Digium profiles alone for other phone types and 404s for an unknown phone', async () => {
    q1.mockResolvedValue({ type: 'polycom' });
    route((sql) => (/FROM nss_conf/.test(sql) ? [{ name: '2001' }] : []));
    await phones.deletePhone('00:15:65:aa:bb:cc');
    expect(rmDigium).not.toHaveBeenCalled();
    q1.mockResolvedValue(null);
    await expect(phones.deletePhone('00:15:65:aa:bb:cc')).rejects.toMatchObject({ status: 404 });
    await expect(phones.deletePhone('00:00:00:00:00:00')).rejects.toMatchObject({ status: 400 });
  });

  it('turns file-removal problems into warnings', async () => {
    q1.mockResolvedValue({ type: 'polycom' });
    rmTftp.mockResolvedValue(['a.cfg: EACCES']);
    expect((await phones.deletePhone('00:15:65:aa:bb:cc')).warnings).toEqual(['phone files: a.cfg: EACCES']);
  });
});

describe('removeTftpFiles', () => {
  const real = jest.requireActual('../src/services/phonemgr-bridge') as typeof bridge;

  it('removes only files named <anything>_<this mac>.<anything>', async () => {
    jest.spyOn(fs.promises, 'readdir').mockResolvedValue([
      'features_001565aabbcc.txt', 'code_001565aabbcc.txt', 'phone_001565aabbcc.cfg', 'directory_001565aabbcc.txt',
      'phone_001565aabbdd.cfg', 'phone_1001565aabbcc.cfg', 'code_001565aabbcc', '001565aabbcc.cfg', 'x_001565AABBCC.cfg',
    ] as never);
    const unlink = jest.spyOn(fs.promises, 'unlink').mockResolvedValue(undefined);
    expect(await real.removeTftpFiles('00:15:65:aa:bb:cc')).toEqual([]);
    expect(unlink.mock.calls.map((c) => String(c[0]).replace('/tftpboot/', '')).sort()).toEqual([
      'code_001565aabbcc.txt', 'directory_001565aabbcc.txt', 'features_001565aabbcc.txt', 'phone_001565aabbcc.cfg',
    ]);
    jest.restoreAllMocks();
  });

  it('refuses anything that is not a MAC and tolerates a missing /tftpboot', async () => {
    expect(await real.removeTftpFiles('../../etc')).toEqual(['invalid MAC address']);
    jest.spyOn(fs.promises, 'readdir').mockRejectedValue(Object.assign(new Error('no'), { code: 'ENOENT' }));
    expect(await real.removeTftpFiles('00:15:65:aa:bb:cc')).toEqual([]);
    jest.restoreAllMocks();
  });
});

describe('phone routes', () => {
  const ctl = new ProvisioningController();
  const req = (extra: Record<string, unknown> = {}) => ({ params: {}, body: {}, ...extra }) as never;

  it('returns the detail with features as booleans and the linked extensions', async () => {
    q1.mockResolvedValue({ mac: '00:15:65:aa:bb:cc', type: 'digium', owner: 'Alice', description: 'Front desk', code: 'D62', GMT: -6, ringtone: 'Digium' });
    route((sql) => {
      if (/FROM owners/.test(sql)) return [{ owner: 'Bob' }];
      if (/FROM nss_conf/.test(sql)) return [{ name: '2001', line: 1 }];
      if (/FROM features WHERE mac = \?$/.test(sql)) return [{ feature: 'BLF', initval: 'off' }];
      if (/FROM customringtones/.test(sql)) return [{ name: 'MyTone' }];
      return [];
    });
    const res = (await ctl.getPhone(req({ params: { mac: '00:15:65:AA:BB:CC' } }))) as { data: phones.PhoneDetail };
    expect(res.data).toMatchObject({
      mac: '00:15:65:aa:bb:cc', type: 'digium', owner: 'Alice', extra_owners: ['Bob'], gmt: -6,
      extensions: [{ ext: '2001', line: 1 }], custom_ringtones: ['MyTone'],
      features: { BLF: false, OTR: false, Ringtone: true },
    });
  });

  it('404s for an unknown phone and refuses a malformed MAC without touching the database', async () => {
    await expect(ctl.getPhone(req({ params: { mac: '00:15:65:aa:bb:cc' } }))).rejects.toMatchObject({ status: 404 });
    q1.mockClear();
    await expect(ctl.getPhone(req({ params: { mac: "x' OR 1=1" } }))).rejects.toMatchObject({ status: 404 });
    expect(q1).not.toHaveBeenCalled();
  });

  it('maps validation errors to 400 and conflicts to 409', async () => {
    await expect(ctl.createPhone(req({ body: { ...BODY, mac: 'bad' } }))).rejects.toMatchObject({ status: 400 });
    q1.mockResolvedValue({ mac: 'x' });
    await expect(ctl.createPhone(req({ body: BODY }))).rejects.toMatchObject({ status: 409 });
  });
});
