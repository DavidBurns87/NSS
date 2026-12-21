import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parsePhonebook, readPhonebook } from '../src/services/phonebook';

// The shape the PBX's phonebook script writes (phonebook.php).
const GLOBAL_XML = `<phonebooks>
 <contacts>
  <contact
   first_name="Alice"
   last_name="Smith"
   has_voicemail="1"
   contact_type="sip"
   account_id="3001"
   organization="Acme &amp; Sons">
   <numbers>
    <number dial="3001" dial_prefix="" label="Extension" primary="1" />
   </numbers>
  </contact>
  <!-- <contact first_name="Hidden" account_id="9" /> -->
  <contact first_name="Bob" last_name="" account_id="3002" organization="">
   <numbers>
    <number dial="2565550100" label="Cell" />
    <number dial="3002" label="Extension" primary="1" />
   </numbers>
  </contact>
  <contact first_name='Cy' last_name='O&apos;Neil' account_id='3003' />
  <contact first_name="Nobody" />
 </contacts>
</phonebooks>
`;

describe('parsePhonebook', () => {
  const list = parsePhonebook(GLOBAL_XML);

  it('reads the name, extension, company and number of each contact', () => {
    expect(list[0]).toEqual({
      name: 'Alice Smith', first_name: 'Alice', last_name: 'Smith', extension: '3001', company: 'Acme & Sons', phone: '3001',
      numbers: [{ dial: '3001', label: 'Extension', primary: true }],
    });
  });
  it('dials the primary number, else the first, else the extension', () => {
    expect(list[1].phone).toBe('3002');
    expect(list[1].name).toBe('Bob');
    expect(list[2].phone).toBe('3003');
    expect(list[2].last_name).toBe("O'Neil");
  });
  it('skips comments and contacts with nothing to dial', () => {
    expect(list.map((c) => c.extension)).toEqual(['3001', '3002', '3003']);
  });
  it('returns nothing for text that is not a phonebook', () => {
    expect(parsePhonebook('')).toEqual([]);
    expect(parsePhonebook('<html>nope</html>')).toEqual([]);
  });
});

describe('readPhonebook', () => {
  it('reads a file and reports its time', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-'));
    const file = path.join(dir, 'global.xml');
    fs.writeFileSync(file, GLOBAL_XML);
    const r = await readPhonebook(file);
    expect(r.available).toBe(true);
    expect(r.contacts).toHaveLength(3);
    expect(r.updated_at).toMatch(/^\d{4}-\d\d-\d\dT/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it('says so when the file is missing, without throwing', async () => {
    const r = await readPhonebook('/nonexistent/global.xml');
    expect(r).toMatchObject({ available: false, contacts: [], updated_at: null, error: 'The phonebook file does not exist' });
  });
});
