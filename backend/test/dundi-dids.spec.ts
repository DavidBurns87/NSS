/** ext-dundi-DIDs.conf: where lines go, what is removed, and the file handling (temporary files). */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setLogLevel } from '../src/core/logger';
import { addEntries, advertiseDids, removeEntries, withdrawDids } from '../src/services/dundi-dids';

beforeAll(() => setLogLevel('CRITICAL'));

describe('addEntries', () => {
  it('puts new numbers directly under the header, in order', () => {
    const text = '[dundi-DID-advertise]\nexten = 2566043659,1,NoOp()\n';
    expect(addEntries(text, ['2565551200', '2565551201'])).toBe(
      '[dundi-DID-advertise]\nexten = 2565551200,1,NoOp()\nexten = 2565551201,1,NoOp()\nexten = 2566043659,1,NoOp()\n',
    );
  });
  it('finds the header when it is not the first line', () => {
    expect(addEntries('; DUNDi\n\n[dundi-DID-advertise]\n', ['2565551200'])).toBe('; DUNDi\n\n[dundi-DID-advertise]\nexten = 2565551200,1,NoOp()\n');
  });
  it('creates the header at the top when the file has none, and for an empty file', () => {
    expect(addEntries('', ['2565551200'])).toBe('[dundi-DID-advertise]\nexten = 2565551200,1,NoOp()\n');
    expect(addEntries('[other]\nexten = 1,1,Hangup()\n', ['2565551200'])).toBe('[dundi-DID-advertise]\nexten = 2565551200,1,NoOp()\n[other]\nexten = 1,1,Hangup()\n');
  });
  it('never adds a number twice, whatever form the existing line has', () => {
    const text = '[dundi-DID-advertise]\nexten => 2565551200,1,Answer()\nexten=2565551201,1,NoOp()\n';
    expect(addEntries(text, ['2565551200', '2565551201'])).toBe(text);
    expect(addEntries('[dundi-DID-advertise]\n', ['2565551200', '2565551200'])).toBe('[dundi-DID-advertise]\nexten = 2565551200,1,NoOp()\n');
  });
  it('ignores anything that is not a plain number', () => {
    expect(addEntries('[dundi-DID-advertise]\n', ["1;DROP", '12', '2565551200\nexten = 1,1,Hangup()'])).toBe('[dundi-DID-advertise]\n');
  });
  it('matches the header case-insensitively and keeps Windows-style spacing out of it', () => {
    expect(addEntries('[DUNDI-did-advertise]  ; x\n', ['2565551200'])).toBe('[DUNDI-did-advertise]  ; x\nexten = 2565551200,1,NoOp()\n');
  });
});

describe('removeEntries', () => {
  const text = '[dundi-DID-advertise]\nexten = 2565551200,1,NoOp()\nexten => 2565551201,1,NoOp()\nexten = 2565551202,1,NoOp()\nexten = 2565551200,2,Hangup()\n; exten = 2565551200,1,NoOp()\n';
  it('removes only the exact line, in either = or => form', () => {
    expect(removeEntries(text, ['2565551200', '2565551201'])).toBe('[dundi-DID-advertise]\nexten = 2565551202,1,NoOp()\nexten = 2565551200,2,Hangup()\n; exten = 2565551200,1,NoOp()\n');
  });
  it('leaves hand-edited lines for the same number alone', () => {
    const hand = '[dundi-DID-advertise]\nexten = 2565551200,1,Answer()\n';
    expect(removeEntries(hand, ['2565551200'])).toBe(hand);
  });
  it('returns the text unchanged when there is nothing to remove', () => {
    expect(removeEntries(text, ['2569999999'])).toBe(text);
    expect(removeEntries(text, [])).toBe(text);
  });
});

describe('file handling', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dundi-'));
    file = path.join(dir, 'ext-dundi-DIDs.conf');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('adds, then removes, and leaves no temporary file', async () => {
    fs.writeFileSync(file, '[dundi-DID-advertise]\n', { mode: 0o640 });
    expect(await advertiseDids(['2565551200'], file)).toEqual([]);
    expect(fs.readFileSync(file, 'utf8')).toBe('[dundi-DID-advertise]\nexten = 2565551200,1,NoOp()\n');
    expect(fs.statSync(file).mode & 0o777).toBe(0o640);
    expect(await withdrawDids(['2565551200'], file)).toEqual([]);
    expect(fs.readFileSync(file, 'utf8')).toBe('[dundi-DID-advertise]\n');
    expect(fs.readdirSync(dir)).toEqual(['ext-dundi-DIDs.conf']);
  });
  it('creates a missing file when adding, but not when removing', async () => {
    expect(await withdrawDids(['2565551200'], file)).toEqual([]);
    expect(fs.existsSync(file)).toBe(false);
    await advertiseDids(['2565551200'], file);
    expect(fs.readFileSync(file, 'utf8')).toBe('[dundi-DID-advertise]\nexten = 2565551200,1,NoOp()\n');
  });
  it('does not rewrite the file when nothing changes', async () => {
    fs.writeFileSync(file, '[dundi-DID-advertise]\nexten = 2565551200,1,NoOp()\n');
    const before = fs.statSync(file).mtimeMs;
    await new Promise((r) => setTimeout(r, 15));
    await advertiseDids(['2565551200'], file);
    expect(fs.statSync(file).mtimeMs).toBe(before);
  });
  it('returns a warning instead of throwing when the file cannot be written', async () => {
    fs.writeFileSync(file, 'x'); // a regular file where a directory is needed
    const blocked = path.join(file, 'ext-dundi-DIDs.conf');
    for (const run of [advertiseDids, withdrawDids]) {
      const w = await run(['2565551200'], blocked);
      expect(w).toHaveLength(1);
      expect(w[0]).toMatch(/could not be updated/);
    }
  });
  it('keeps every line when many saves run at once', async () => {
    fs.writeFileSync(file, '[dundi-DID-advertise]\n');
    await Promise.all(Array.from({ length: 25 }, (_, i) => advertiseDids([`25655512${String(i).padStart(2, '0')}`], file)));
    expect(fs.readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(26);
  });
});
