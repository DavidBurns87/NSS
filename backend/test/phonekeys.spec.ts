/** Personal phone keys: model layouts, the two DPMA file formats, and reading existing files back. */

import { entriesFromFiles, keyFilePaths, keyLayout, keySlot, keysXml, modelOf, parseKeys, parsePeople, peopleXml, xmlEscape, type KeyEntry } from '../src/services/phonegen/phonekeys';

const e = (n: string, first = 'Front', last = 'Desk', org = 'Acme'): KeyEntry => ({ first_name: first, last_name: last, organization: org, number: n });

describe('modelOf', () => {
  it.each([['P320-12', 'P320'], ['D62-2_6_1', 'D62'], ['p325-9', 'P325'], ['3.2.7.ld', ''], ['', '']])('%s -> %s', (i, o) => expect(modelOf(i)).toBe(o));
});

describe('keyLayout', () => {
  it('P325/P330: 12 keys, 20 pages, the lines take the first keys of every page', () => {
    const l = keyLayout('digiump', 'P325-12', 6);
    expect(l).toMatchObject({ supported: true, family: 'digiump', keys: 12, pages: 20, location: 'main', reserved: 6, perPage: 6, max: 120 });
  });
  it('P320 has 4 keys and one page', () => {
    expect(keyLayout('digiump', 'P320-12', 1)).toMatchObject({ keys: 4, pages: 1, reserved: 1, perPage: 3, max: 3 });
  });
  it('P310 and P315 have no line keys; D80 has no presence', () => {
    for (const [t, c] of [['digiump', 'P310-1'], ['digiump', 'P315-1'], ['digium', 'D80-1']]) {
      const l = keyLayout(t, c, 1);
      expect(l.supported).toBe(false);
      expect(l.reason).not.toBe('');
    }
  });
  it('D65: 6 keys, 4 pages; D40-D62: 2 keys', () => {
    expect(keyLayout('digium', 'D65-2_6_1', 2)).toMatchObject({ family: 'digium', keys: 6, pages: 4, reserved: 2, perPage: 4, max: 16 });
    for (const m of ['D40', 'D45', 'D60', 'D62']) expect(keyLayout('digium', `${m}-2_6_1`, 1)).toMatchObject({ keys: 2, pages: 1, perPage: 1, max: 1 });
  });
  it('D70 uses its side panel: 20 keys, 5 pages, none held by lines', () => {
    expect(keyLayout('digium', 'D70-2_6_1', 3)).toMatchObject({ location: 'side', keys: 20, pages: 5, reserved: 0, perPage: 20, max: 100 });
  });
  it('is unsupported when the lines take every key, for other vendors and for unknown models', () => {
    expect(keyLayout('digium', 'D62-2_6_1', 2).supported).toBe(false);
    expect(keyLayout('yealink', 'T46', 1).supported).toBe(false);
    expect(keyLayout('digium', 'D99-1', 1).reason).toContain('D99');
    expect(keyLayout('digium', 'weird', 1).reason).toContain('could not be read');
  });
});

describe('keySlot', () => {
  it('starts each page again at the first free key', () => {
    const l = keyLayout('digiump', 'P325-12', 6);
    expect([0, 5, 6, 11, 12].map((p) => keySlot(l, p))).toEqual([
      { page: 1, index: 6 }, { page: 1, index: 11 }, { page: 2, index: 6 }, { page: 2, index: 11 }, { page: 3, index: 6 },
    ]);
  });
});

describe('paths', () => {
  it('Digium P: both files in digium_phone_files, the key file with -BLF', () => {
    expect(keyFilePaths('digiump', '4331')).toEqual({ people: '/var/www/html/digium_phone_files/4331.xml', keys: '/var/www/html/digium_phone_files/4331-BLF.xml' });
  });
  it('Digium D: people file in digium_phones, key file named like the people file in digium_phone_files', () => {
    expect(keyFilePaths('digium', '4331')).toEqual({ people: '/var/lib/asterisk/digium_phones/4331.xml', keys: '/var/www/html/digium_phone_files/4331.xml' });
  });
});

describe('files', () => {
  it('writes the people file in the PhoneManager shape', () => {
    expect(peopleXml([e('5001', 'Front', 'Desk', 'Acme Co')])).toBe(
`<phonebooks>
 <contacts group_name="BLF" editable="0" id="2">
  <contact
   id="5001"
   first_name="Front"
   last_name="Desk"
   contact_type="sip"
   organization="Acme Co">
   <actions>
    <action id="primary" dial="5001" name="Dial" label="Dial" />
   </actions>
  </contact>
 </contacts>
</phonebooks>
`);
  });

  it('writes the key file with the index restarting at the first free key on each page', () => {
    const l = keyLayout('digiump', 'P320-12', 1); // 3 free keys, from index 1
    const xml = keysXml([e('1'), e('2'), e('3'), e('4')], l);
    expect([...xml.matchAll(/<blf_item location="(\w+)" index="(\d+)" contact_id="(\d+)">/g)].map((m) => m.slice(1))).toEqual([
      ['main', '1', '1'], ['main', '2', '2'], ['main', '3', '3'], ['main', '1', '4'],
    ]);
    expect(xml.startsWith('<config>\n <smart_blf>\n  <blf_items>\n   <blf_item location="main" index="1" contact_id="1">\n    <behaviors>\n     <behavior press_action="primary" press_function="dial" />')).toBe(true);
    expect(xml).toContain('<indicator target_status="on_the_phone" ring="0" led_color="green" led_state="fast"/>');
    expect(xml.endsWith('  </blf_items>\n </smart_blf>\n</config>\n')).toBe(true);
  });

  it('writes location="side" from index 0 for a D70', () => {
    const xml = keysXml([e('7')], keyLayout('digium', 'D70-1', 2));
    expect(xml).toContain('<blf_item location="side" index="0" contact_id="7">');
  });

  it('escapes names so a quote or ampersand cannot break the file', () => {
    expect(xmlEscape(`A & "B" <c> 'd'`)).toBe('A &amp; &quot;B&quot; &lt;c&gt; &apos;d&apos;');
    const x = peopleXml([e('1', 'Tom & Jerry', '"Q"', 'A<B')]);
    expect(x).toContain('first_name="Tom &amp; Jerry"');
    expect(x).toContain('last_name="&quot;Q&quot;"');
    expect(x).toContain('organization="A&lt;B"');
  });

  it('reads back what it wrote, in key order', () => {
    const l = keyLayout('digiump', 'P325-12', 6);
    const list = [e('5003', 'C', 'Three'), e('5001', 'A', 'One', 'Tom & Co'), e('5002', 'B', 'Two')];
    expect(entriesFromFiles(peopleXml(list), keysXml(list, l), l)).toEqual(list);
    expect(parsePeople(peopleXml(list)).get('5001')?.organization).toBe('Tom & Co');
    expect(parseKeys(keysXml(list, l)).map((k) => k.index)).toEqual([6, 7, 8]);
  });

  it('imports across pages, skips keys with no contact, repeated numbers and the other location', () => {
    const l = keyLayout('digiump', 'P320-12', 1);
    const people = peopleXml([e('1'), e('2'), e('3'), e('4')]);
    let keys = keysXml([e('1'), e('2'), e('3'), e('4')], l);
    keys = keys.replace('</blf_items>', '<blf_item location="main" index="2" contact_id="999"></blf_item><blf_item location="main" index="3" contact_id="1"></blf_item><blf_item location="side" index="0" contact_id="2"></blf_item></blf_items>');
    expect(entriesFromFiles(people, keys, l).map((x) => x.number)).toEqual(['1', '2', '3', '4']);
  });

  it('takes the dial number from the action when the id differs, and ignores comments', () => {
    const xml = '<phonebooks><!-- <contact id="x"></contact> --><contacts><contact id="c1" first_name="A" last_name="B" organization=""><actions><action id="primary" dial="5555" /></actions></contact></contacts></phonebooks>';
    expect([...parsePeople(xml).values()]).toEqual([{ first_name: 'A', last_name: 'B', organization: '', number: '5555' }]);
  });
});
