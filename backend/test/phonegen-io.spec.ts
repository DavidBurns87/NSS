/**
 * The parts of phone file generation around the generators: the context loader (pool mocked), the
 * writer (a temporary directory), the res_digium_phone.conf edits, the settings a generator needs,
 * and which vendors OpDesk generates for itself.
 */

jest.mock('../src/db/pool', () => {
  const actual = jest.requireActual('../src/db/pool');
  return { ...actual, query: jest.fn(), queryOne: jest.fn(), execute: jest.fn() };
});

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as pool from '../src/db/pool';
import { setLogLevel } from '../src/core/logger';
import { generatorFor, GENERATORS } from '../src/services/phonegen';
import { addInclude, dropInclude } from '../src/services/phonegen/includes';
import { loadContext } from '../src/services/phonegen/loader';
import { enabledVendors, generatePhoneFiles, handledHere } from '../src/services/phonegen/service';
import { applyResult, dropProfile } from '../src/services/phonegen/writer';
import type { GenResult, PhoneContext } from '../src/services/phonegen/types';

const q = pool.query as jest.Mock;
const q1 = pool.queryOne as jest.Mock;

beforeAll(() => setLogLevel('CRITICAL'));

function ctx(over: Partial<PhoneContext> = {}): PhoneContext {
  return {
    mac: '00:15:65:aa:bb:cc',
    type: 'digiump',
    code: 'P320-12',
    gmt: -6,
    ringtone: 'Digium',
    lines: [
      { line: 1, ext: '3101', callerid: '"Bob Jones" <3101>', secret: 's1', mailbox: '3101@default', cdr: '12' },
      { line: 2, ext: '3102', callerid: '"Carol" <3102>', secret: 's2', mailbox: '', cdr: '12' },
    ],
    features: [],
    company: null,
    customRingtones: [],
    settings: { serverIp: '192.0.2.10', polycomAdminPassword: 'a', polycomUserPassword: 'u' },
    assetExists: () => false,
    ...over,
  };
}

describe('registry', () => {
  it('matches the types PhoneManager matched', () => {
    expect(generatorFor('digium')?.id).toBe('digium');
    expect(generatorFor('Digium')?.id).toBe('digium');
    expect(generatorFor('digiump')?.id).toBe('digiump');
    expect(generatorFor('yealink')?.id).toBe('yealink');
    expect(generatorFor('polycom')?.id).toBe('polycom');
    // Polycom was an exact comparison.
    expect(generatorFor('Polycom')).toBeUndefined();
    expect(generatorFor('aastra')).toBeUndefined();
    expect(generatorFor('adtran')).toBeUndefined();
  });
  it('has one generator per id', () => {
    const ids = GENERATORS.map((g) => g.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const g of GENERATORS) expect(GENERATORS.filter((o) => o.matches(g.id))).toHaveLength(1);
  });
});

describe('generators: missing settings and lines', () => {
  it('P series writes nothing and says why when PHONE_SERVER_IP is missing', () => {
    const r = generatorFor('digiump')!.generate(ctx({ settings: { serverIp: '', polycomAdminPassword: '', polycomUserPassword: '' } }));
    expect(r.files).toEqual([]);
    expect(r.warnings.join(' ')).toMatch(/PHONE_SERVER_IP/);
  });
  it('Polycom skips phone_<mac>.cfg, and only that, without the handset passwords', () => {
    const r = generatorFor('polycom')!.generate(ctx({ type: 'polycom', code: '3.2.7.ld', settings: { serverIp: '', polycomAdminPassword: '', polycomUserPassword: 'u' } }));
    expect(r.files.map((f) => path.basename(f.path)).sort()).toEqual(['001565aabbcc.cfg', 'features_001565aabbcc.cfg']);
    expect(r.warnings.join(' ')).toMatch(/POLYCOM_ADMIN_PASSWORD/);
  });
  it('Polycom with no lines still writes the boot and features files', () => {
    const r = generatorFor('polycom')!.generate(ctx({ type: 'polycom', code: '3.2.7.ld', lines: [] }));
    expect(r.files).toHaveLength(2);
    expect(r.warnings).toEqual([]);
  });
  it.each(['digium', 'digiump', 'yealink'])('%s writes nothing for a phone with no lines', (type) => {
    const r = generatorFor(type)!.generate(ctx({ type, lines: [] }));
    expect(r.files).toEqual([]);
    expect(r.includeAdd).toEqual([]);
  });
  it('P series names the profile after the first line and drops the later lines', () => {
    const r = generatorFor('digiump')!.generate(ctx());
    expect(r.includeAdd).toEqual(['/var/lib/asterisk/phoneprov/phone_3101.cfg']);
    expect(r.dropProfiles).toEqual(['3102']);
  });
  it('a repeated line number replaces the earlier row, as the PHP array did', () => {
    const lines = [
      { line: 1, ext: '3101', callerid: '"A B" <3101>', secret: 'old', mailbox: '', cdr: '1' },
      { line: 1, ext: '3101', callerid: '"A B" <3101>', secret: 'new', mailbox: '', cdr: '1' },
    ];
    const r = generatorFor('yealink')!.generate(ctx({ type: 'yealink', lines }));
    const cfg = r.files.find((f) => f.path.endsWith('.cfg'))!.content;
    expect(cfg).toContain('password=new');
    expect(cfg).not.toContain('password=old');
  });
});

describe('res_digium_phone.conf edits', () => {
  it('adds an include once', () => {
    const once = addInclude('', '/var/lib/asterisk/phoneprov/phone_1.cfg');
    expect(once).toBe('#include /var/lib/asterisk/phoneprov/phone_1.cfg\n');
    expect(addInclude(once, '/var/lib/asterisk/phoneprov/phone_1.cfg')).toBe(once);
  });
  it('starts a new line when the file does not end with one', () => {
    expect(addInclude('; header', '/x/phone_2.cfg')).toBe('; header\n#include /x/phone_2.cfg\n');
  });
  it('does not treat 1.cfg as 21.cfg', () => {
    const text = '#include /x/phone_21.cfg\n';
    expect(addInclude(text, '/x/phone_1.cfg')).toBe(`${text}#include /x/phone_1.cfg\n`);
    expect(dropInclude(text, '1')).toBe(text);
  });
  it('removes only the named extension', () => {
    expect(dropInclude('#include /x/phone_1.cfg\n#include /x/phone_2.cfg\n', '1')).toBe('#include /x/phone_2.cfg\n');
  });
});

describe('writer', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phonegen-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const result = (over: Partial<GenResult> = {}): GenResult => ({ files: [], includeAdd: [], dropProfiles: [], warnings: [], ...over });

  it('creates directories, replaces files whole and leaves no temporary file behind', async () => {
    const file = path.join(dir, 'a', 'b', 'x.cfg');
    expect(await applyResult(result({ files: [{ path: file, content: 'one' }] }), path.join(dir, 'conf'))).toEqual([]);
    await applyResult(result({ files: [{ path: file, content: 'two' }] }), path.join(dir, 'conf'));
    expect(fs.readFileSync(file, 'utf8')).toBe('two');
    expect(fs.readdirSync(path.join(dir, 'a', 'b'))).toEqual(['x.cfg']);
  });
  it('reports a file it cannot write and still writes the rest', async () => {
    fs.writeFileSync(path.join(dir, 'blocker'), 'x');
    const problems = await applyResult(
      result({ files: [{ path: path.join(dir, 'blocker', 'no.cfg'), content: 'x' }, { path: path.join(dir, 'ok.cfg'), content: 'y' }] }),
      path.join(dir, 'conf'),
    );
    expect(problems).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, 'ok.cfg'), 'utf8')).toBe('y');
  });
  it('adds the include to a missing conf file, and removes dropped profiles', async () => {
    const conf = path.join(dir, 'res_digium_phone.conf');
    fs.writeFileSync(path.join(dir, 'phone_3102.cfg'), 'old');
    fs.writeFileSync(conf, '#include /v/phone_3102.cfg\n');
    const problems = await applyResult(result({ includeAdd: ['/v/phone_3101.cfg'], dropProfiles: ['3102'], profileDir: dir }), conf);
    expect(problems).toEqual([]);
    expect(fs.readFileSync(conf, 'utf8')).toBe('#include /v/phone_3101.cfg\n');
    expect(fs.existsSync(path.join(dir, 'phone_3102.cfg'))).toBe(false);
  });
  it('does not lose an include when two saves run at once', async () => {
    const conf = path.join(dir, 'res_digium_phone.conf');
    await Promise.all(Array.from({ length: 12 }, (_, i) => applyResult(result({ includeAdd: [`/v/phone_${i}.cfg`] }), conf)));
    expect(fs.readFileSync(conf, 'utf8').trim().split('\n')).toHaveLength(12);
  });
  it('refuses an extension that is not a plain name', async () => {
    expect((await dropProfile('../x', path.join(dir, 'c'), dir))[0]).toMatch(/invalid/);
  });
});

describe('loader', () => {
  beforeEach(() => {
    q.mockReset();
    q1.mockReset();
    delete process.env.PHONE_SERVER_IP;
  });

  it('returns null for an unknown phone', async () => {
    q1.mockResolvedValueOnce(null);
    expect(await loadContext('00:15:65:aa:bb:cc')).toBeNull();
  });
  it('maps rows into the context with the same queries PhoneManager made', async () => {
    process.env.PHONE_SERVER_IP = ' 192.0.2.10 ';
    q1.mockResolvedValueOnce({ type: 'digiump', code: 'P320-12', GMT: -6, ringtone: 'Digium' }).mockResolvedValueOnce({ company: 'Acme', mcastport: 5555 });
    q.mockResolvedValueOnce([{ line: 1, name: '3101', callerid: '"A B" <3101>', password: 'pw', mailboxes: null, accountcode: 12 }])
      .mockResolvedValueOnce([{ feature: 'BLF', initval: 'on' }])
      .mockResolvedValueOnce([{ mac: 'm', name: 'n', filename: 'f' }]);
    const c = (await loadContext('00:15:65:aa:bb:cc'))!;
    expect(c.lines).toEqual([{ line: 1, ext: '3101', callerid: '"A B" <3101>', secret: 'pw', mailbox: '', cdr: '12' }]);
    expect(c.company).toEqual({ company: 'Acme', mcastport: '5555' });
    expect(c.settings.serverIp).toBe('192.0.2.10');
    expect(c.features).toEqual([{ feature: 'BLF', value: 'on' }]);
    expect(c.customRingtones).toEqual([{ mac: 'm', name: 'n', filename: 'f' }]);
    const sqls = q.mock.calls.map((a) => a[0] as string);
    expect(sqls[0]).toMatch(/FROM nss_conf WHERE mac = \? ORDER BY line/);
    expect(sqls[1]).toMatch(/FROM features WHERE mac = \?$/);
    expect(q1.mock.calls[1][1]).toEqual(['12']);
    for (const call of [...q.mock.calls, ...q1.mock.calls]) expect(call[2]).toBe('pbx');
  });
});

describe('service', () => {
  afterEach(() => {
    delete process.env.PHONEGEN_TS_TYPES;
    q.mockReset();
    q1.mockReset();
  });

  it('is off until vendors are listed', () => {
    expect(enabledVendors().size).toBe(0);
    expect(handledHere('digiump')).toBe(false);
    process.env.PHONEGEN_TS_TYPES = ' DigiumP , yealink ';
    expect(handledHere('digiump')).toBe(true);
    expect(handledHere('yealink')).toBe(true);
    expect(handledHere('digium')).toBe(false);
    expect(handledHere('aastra')).toBe(false);
  });
  it('skips a phone that is not in the database', async () => {
    q1.mockResolvedValueOnce(null);
    expect(await generatePhoneFiles('00:15:65:aa:bb:cc')).toMatchObject({ ok: true, skipped: true });
  });
  it('says so when a phone type has no generator', async () => {
    q1.mockResolvedValueOnce({ type: 'aastra', code: 'x', GMT: 0, ringtone: '' });
    q.mockResolvedValue([]);
    const r = await generatePhoneFiles('00:15:65:aa:bb:cc');
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/no file generator for phone type "aastra"/);
  });
  it('reports a database failure instead of throwing', async () => {
    q1.mockRejectedValueOnce(new Error('db down'));
    const r = await generatePhoneFiles('00:15:65:aa:bb:cc');
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/db down/);
  });
});

describe('bridge hand-off', () => {
  // The bridge sends a phone to the TypeScript generators only when its vendor is switched on.
  it('uses OpDesk for a listed vendor and does not look for PhoneManager', async () => {
    jest.resetModules();
    process.env.PHONEGEN_TS_TYPES = 'yealink';
    process.env.PHONEMGR_DIR = '/nonexistent';
    const { regeneratePhoneFiles } = await import('../src/services/phonemgr-bridge');
    const p = await import('../src/db/pool');
    (p.queryOne as jest.Mock).mockResolvedValueOnce({ type: 'yealink' }).mockResolvedValueOnce(null);
    const r = await regeneratePhoneFiles('00:15:65:aa:bb:cc');
    // Phone lookup by the generator finds nothing, which is a skip, not a "PhoneManager not found".
    expect(r).toMatchObject({ ok: true, skipped: true });
    delete process.env.PHONEGEN_TS_TYPES;
    delete process.env.PHONEMGR_DIR;
  });
  it('still reaches for PhoneManager when the vendor is not listed', async () => {
    jest.resetModules();
    process.env.PHONEMGR_DIR = '/nonexistent';
    const { regeneratePhoneFiles } = await import('../src/services/phonemgr-bridge');
    const p = await import('../src/db/pool');
    (p.queryOne as jest.Mock).mockResolvedValueOnce({ type: 'yealink' });
    const r = await regeneratePhoneFiles('00:15:65:aa:bb:cc');
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/PhoneManager was not found/);
    delete process.env.PHONEMGR_DIR;
  });
});
