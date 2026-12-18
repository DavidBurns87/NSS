/**
 * Associations: input validation, the checks before a link (extension free, phone exists, line
 * free), the statements a link / unlink issues (pool mocked), restoring the phone when a link
 * fails, and what unlinking line 1 takes with it.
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
import * as assoc from '../src/services/associations';
import * as bridge from '../src/services/phonemgr-bridge';
import { ProvisioningController } from '../src/api/routes/provisioning.controller';

const q = pool.query as jest.Mock;
const q1 = pool.queryOne as jest.Mock;
const ex = pool.execute as jest.Mock;
const regen = bridge.regeneratePhoneFiles as jest.Mock;
const rmDigium = bridge.removeDigiumProfile as jest.Mock;

const MAC = '00:15:65:aa:bb:01';
const issued = () => ex.mock.calls.map((c) => String(c[0]).replace(/\s+/g, ' ').trim());

type Handler = (params: unknown[]) => unknown;
function routeOne(routes: [RegExp, Handler][]) {
  q1.mockImplementation(async (sql: string, params: unknown[]) => {
    for (const [re, h] of routes) if (re.test(sql)) return h(params);
    return null;
  });
}

beforeAll(() => setLogLevel('ERROR'));
beforeEach(() => {
  jest.clearAllMocks();
  ex.mockResolvedValue({ affectedRows: 1 });
  q.mockResolvedValue([]);
  q1.mockResolvedValue(null);
  regen.mockResolvedValue({ ok: true, skipped: false, message: 'ok' });
  rmDigium.mockResolvedValue([]);
});

describe('parseLinkInput', () => {
  it('normalises the MAC and accepts lines 1 to 4', () => {
    expect(assoc.parseLinkInput({ ext: '2001', mac: '00:15:65:AA:BB:01', line: 2 })).toEqual({ ext: '2001', mac: MAC, line: 2 });
  });

  it.each([
    [{ ext: '', mac: MAC, line: 1 }, /extension/],
    [{ ext: "20'01", mac: MAC, line: 1 }, /extension/],
    [{ ext: '2001', mac: 'nope', line: 1 }, /phone/],
    [{ ext: '2001', mac: '00:00:00:00:00:00', line: 1 }, /phone/],
    [{ ext: '2001', mac: MAC, line: 0 }, /Line must be/],
    [{ ext: '2001', mac: MAC, line: 5 }, /Line must be/],
    [{ ext: '2001', mac: MAC, line: 1.5 }, /Line must be/],
    [{ ext: '2001', mac: MAC }, /Line must be/],
  ])('rejects %j', (body, re) => {
    expect(() => assoc.parseLinkInput(body as Record<string, unknown>)).toThrow(re);
  });
});

describe('linkExtension', () => {
  const ep = { name: '2001', callerid: '"Alice Smith" <2001>', accountcode: 12, mac: 'XX:XX:XX:XX:XX:XX', line: 0 };
  const ready = (phone = { mac: MAC, description: 'AVAILABLE', owner: 'UNASSIGNED', type: 'digium' }) =>
    routeOne([
      [/FROM nss_conf WHERE name/, () => ep],
      [/FROM phones WHERE mac/, () => phone],
      [/FROM companys/, () => ({ company: 'ACME Corp' })],
    ]);

  it("makes the first user of a phone its owner and sets the company as the description", async () => {
    ready();
    const res = await assoc.linkExtension({ ext: '2001', mac: MAC, line: 1 });
    expect(res).toEqual({ ext: '2001', mac: MAC, warnings: [] });
    expect(issued()).toEqual([
      'UPDATE phones SET description = ?, owner = ? WHERE mac = ?',
      'UPDATE nss_conf SET mac = ?, description = ?, line = ? WHERE name = ?',
    ]);
    expect(ex.mock.calls[0][1]).toEqual(['ACME Corp', 'Alice Smith', MAC]);
    expect(ex.mock.calls[1][1]).toEqual([MAC, 'ACME Corp', 1, '2001']);
    expect(regen).toHaveBeenCalledWith(MAC, { assocOnly: true });
  });

  it('adds a further user to the owners table when the phone already has an owner', async () => {
    ready({ mac: MAC, description: 'ACME Corp', owner: 'Bob Jones', type: 'digium' });
    await assoc.linkExtension({ ext: '2001', mac: MAC, line: 2 });
    expect(issued()[0]).toBe('INSERT IGNORE INTO owners (mac, owner) VALUES (?, ?)');
    expect(ex.mock.calls[0][1]).toEqual([MAC, 'Alice Smith']);
  });

  it("keeps the phone's own description when the extension's company is unknown", async () => {
    routeOne([
      [/FROM nss_conf WHERE name/, () => ep],
      [/FROM phones WHERE mac/, () => ({ mac: MAC, description: 'Front desk', owner: 'UNASSIGNED', type: 'digium' })],
    ]);
    await assoc.linkExtension({ ext: '2001', mac: MAC, line: 1 });
    expect(ex.mock.calls[1][1]).toEqual([MAC, 'Front desk', 1, '2001']);
  });

  it('never puts a value into the SQL text', async () => {
    ready();
    await assoc.linkExtension({ ext: '2001', mac: MAC, line: 1 });
    for (const s of issued()) expect(s).not.toMatch(/Alice|ACME|2001|00:15/);
  });

  it('is 404 for an unknown extension or phone', async () => {
    await expect(assoc.linkExtension({ ext: '2001', mac: MAC, line: 1 })).rejects.toMatchObject({ status: 404 });
    routeOne([[/FROM nss_conf WHERE name/, () => ep]]);
    await expect(assoc.linkExtension({ ext: '2001', mac: MAC, line: 1 })).rejects.toMatchObject({ status: 404 });
    expect(ex).not.toHaveBeenCalled();
  });

  it('refuses an extension that is already on a phone', async () => {
    routeOne([[/FROM nss_conf WHERE name/, () => ({ ...ep, mac: '00:15:65:aa:bb:99', line: 1 })]]);
    await expect(assoc.linkExtension({ ext: '2001', mac: MAC, line: 1 })).rejects.toMatchObject({ status: 409 });
    expect(ex).not.toHaveBeenCalled();
  });

  it('refuses a line that is already used on that phone', async () => {
    routeOne([
      [/FROM nss_conf WHERE name/, () => ep],
      [/FROM phones WHERE mac/, () => ({ mac: MAC, description: 'x', owner: 'Bob', type: 'digium' })],
      [/FROM nss_conf WHERE mac = \? AND line/, () => ({ name: '2002' })],
    ]);
    await expect(assoc.linkExtension({ ext: '2001', mac: MAC, line: 1 })).rejects.toThrow(/Line 1 .* already used by extension 2002/);
    expect(ex).not.toHaveBeenCalled();
  });

  it('restores the phone when the link fails partway', async () => {
    ready();
    let n = 0;
    ex.mockImplementation(async () => {
      if (++n === 2) throw new Error('table is full');
      return { affectedRows: 1 };
    });
    await expect(assoc.linkExtension({ ext: '2001', mac: MAC, line: 1 })).rejects.toThrow('table is full');
    expect(issued().at(-1)).toBe('UPDATE phones SET description = ?, owner = ? WHERE mac = ?');
    expect(ex.mock.calls.at(-1)?.[1]).toEqual(['AVAILABLE', 'UNASSIGNED', MAC]);
    expect(regen).not.toHaveBeenCalled();
  });

  it('reports a phone-file failure as a warning', async () => {
    ready();
    regen.mockResolvedValue({ ok: false, skipped: false, message: 'PHP not found' });
    expect((await assoc.linkExtension({ ext: '2001', mac: MAC, line: 1 })).warnings).toEqual(['PHP not found']);
  });
});

describe('unlinkExtension', () => {
  const linked = (line: number) => ({ name: '2001', callerid: '"Alice Smith" <2001>', mac: MAC, line });

  it('frees the whole phone when line 1 is unlinked, and every extension on it', async () => {
    routeOne([
      [/FROM nss_conf WHERE name/, () => linked(1)],
      [/FROM phones WHERE mac/, () => ({ type: 'digium' })],
    ]);
    q.mockResolvedValue([{ name: '2001' }, { name: '2002' }]);
    const res = await assoc.unlinkExtension('2001');
    expect(res).toEqual({ ext: '2001', mac: MAC, unlinked: ['2001', '2002'], warnings: [] });
    expect(issued()).toEqual([
      "UPDATE nss_conf SET mac = ?, description = '', line = 0 WHERE mac = ?",
      "UPDATE phones SET description = 'AVAILABLE', owner = 'UNASSIGNED' WHERE mac = ?",
      'DELETE FROM owners WHERE mac = ?',
    ]);
    expect(ex.mock.calls[0][1]).toEqual(['XX:XX:XX:XX:XX:XX', MAC]);
    expect(rmDigium.mock.calls.map((c) => c[0])).toEqual(['2001', '2002']);
    expect(regen).toHaveBeenCalledWith(MAC, { assocOnly: true });
  });

  it('only unlinks that extension and its owner entry for a later line', async () => {
    routeOne([
      [/FROM nss_conf WHERE name/, () => ({ ...linked(2), name: '2002', callerid: '"Bob Jones" <2002>' })],
      [/FROM phones WHERE mac/, () => ({ type: 'polycom' })],
    ]);
    const res = await assoc.unlinkExtension('2002');
    expect(res.unlinked).toEqual(['2002']);
    expect(issued()).toEqual([
      "UPDATE nss_conf SET mac = ?, description = '', line = 0 WHERE name = ?",
      'DELETE FROM owners WHERE mac = ? AND owner = ?',
    ]);
    expect(ex.mock.calls[1][1]).toEqual([MAC, 'Bob Jones']);
    expect(rmDigium).not.toHaveBeenCalled();
  });

  it('is 404 for an unknown or unlinked extension and 400 for a malformed one', async () => {
    await expect(assoc.unlinkExtension('2001')).rejects.toMatchObject({ status: 404 });
    routeOne([[/FROM nss_conf WHERE name/, () => ({ ...linked(0), mac: 'XX:XX:XX:XX:XX:XX' })]]);
    await expect(assoc.unlinkExtension('2001')).rejects.toMatchObject({ status: 404 });
    await expect(assoc.unlinkExtension("2001' OR 1=1")).rejects.toMatchObject({ status: 400 });
    expect(ex).not.toHaveBeenCalled();
  });
});

describe('lists', () => {
  it('lists linked extensions with the phone type and the name from the caller ID', async () => {
    q.mockResolvedValue([{ name: '2001', callerid: '"Alice Smith" <2001>', mac: '00:15:65:AA:BB:01', line: 1, description: 'ACME Corp', type: 'digium' }]);
    expect(await assoc.listAssociations()).toEqual([{ ext: '2001', name: 'Alice Smith', mac: MAC, line: 1, type: 'digium', description: 'ACME Corp' }]);
  });

  it('offers free extensions and phones with the lines already taken and the Digium model', async () => {
    q.mockImplementation(async (sql: string) => {
      if (/callerid FROM nss_conf WHERE mac IS NULL/.test(sql)) return [{ name: '2003', callerid: '"Carol" <2003>' }];
      if (/FROM phones/.test(sql)) return [{ mac: MAC, type: 'digium', description: 'Front', code: 'D62-2_6_1' }, { mac: '00:04:f2:aa:bb:03', type: 'polycom', description: 'Lab', code: '4.0.11.ld' }];
      return [{ name: '2001', mac: MAC, line: 1 }];
    });
    const o = await assoc.getAssociationOptions();
    expect(o.extensions).toEqual([{ ext: '2003', name: 'Carol' }]);
    expect(o.phones[0]).toMatchObject({ mac: MAC, model: 'D62', used_lines: [{ line: 1, ext: '2001' }] });
    expect(o.phones[1]).toMatchObject({ model: '', used_lines: [] });
    expect(o.max_line).toBe(4);
  });
});

describe('association routes', () => {
  const ctl = new ProvisioningController();
  const req = (extra: Record<string, unknown> = {}) => ({ params: {}, body: {}, ...extra }) as never;

  it('maps validation to 400 and state conflicts to 409', async () => {
    await expect(ctl.linkExtension(req({ body: { ext: '2001', mac: MAC, line: 9 } }))).rejects.toMatchObject({ status: 400 });
    routeOne([[/FROM nss_conf WHERE name/, () => ({ name: '2001', mac: '00:15:65:aa:bb:99', line: 1 })]]);
    await expect(ctl.linkExtension(req({ body: { ext: '2001', mac: MAC, line: 1 } }))).rejects.toMatchObject({ status: 409 });
  });

  it('returns what an unlink freed', async () => {
    routeOne([
      [/FROM nss_conf WHERE name/, () => ({ name: '2001', callerid: '"A" <2001>', mac: MAC, line: 2 })],
      [/FROM phones WHERE mac/, () => ({ type: 'polycom' })],
    ]);
    const res = (await ctl.unlinkExtension(req({ params: { ext: '2001' } }))) as { data: assoc.AssociationResult };
    expect(res.data).toMatchObject({ ext: '2001', mac: MAC, unlinked: ['2001'] });
  });
});
