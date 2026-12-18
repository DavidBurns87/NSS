#!/usr/bin/env python3
"""
Run PhoneManager's PHP on each scenario in scenarios.json and save every file it writes to
expected.json (path -> content). The TypeScript generators in src/services/phonegen are tested
against these files byte for byte.

    capture.py --php-dir /path/to/PhoneManager [--socket /var/run/mysqld/mysqld.sock]

Needs a throwaway MySQL/MariaDB whose root login matches the one PhoneManager's Common.php
connects with (read from that file at run time, never stored here), and php with mysqli.
It writes to the real paths the PHP uses (/tftpboot, /home/polycom, /var/lib/asterisk/...,
/etc/asterisk/res_digium_phone.conf), so run it only on a scratch machine.
"""
import argparse, json, os, re, shutil, subprocess, sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOTS = ['/tftpboot', '/home/polycom', '/var/lib/asterisk/phoneprov', '/var/lib/asterisk/digium_phones']
CONF = '/etc/asterisk/res_digium_phone.conf'
ASSET_DIR = '/var/www/html/digium_phone_files'
MAC_PREFIX = {'digium': '00:15:65', 'digiump': '00:15:65', 'yealink': '00:15:65', 'polycom': '00:04:f2'}


# The real server address and handset passwords are site secrets or site-specific, and this
# repository is public, so the saved files carry stand-ins; the tests pass the same stand-ins in.
REAL_IP = '165.245.131.55'
TEST_IP = '192.0.2.10'
TEST_ADMIN_PW = 'test-admin-password'
TEST_USER_PW = 'test-user-password'


def sanitize(text):
    text = text.replace(REAL_IP, TEST_IP)
    text = re.sub(r'(device\.auth\.localAdminPassword=")[^"]*"', r'\g<1>' + TEST_ADMIN_PW + '"', text)
    text = re.sub(r'(device\.auth\.localUserPassword=")[^"]*"', r'\g<1>' + TEST_USER_PW + '"', text)
    return text


def sql_quote(v):
    return "'" + str(v).replace('\\', '\\\\').replace("'", "''") + "'"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--php-dir', required=True)
    ap.add_argument('--socket', default='/var/run/mysqld/mysqld.sock')
    a = ap.parse_args()

    common = open(os.path.join(a.php_dir, 'Common.php')).read()
    m = re.search(r'mysqli_connect\("127\.0\.0\.1","root","([^"]*)"', common)
    if not m:
        sys.exit('could not find the mysqli_connect call in Common.php')
    env = dict(os.environ, MYSQL_PWD=m.group(1))

    def mysql(sql):
        subprocess.run(['mysql', '-uroot', f'--socket={a.socket}'], input=sql, text=True, env=env, check=True,
                       stderr=subprocess.DEVNULL)

    mysql(open(os.path.join(HERE, 'schema.sql')).read())
    scenarios = json.load(open(os.path.join(HERE, 'scenarios.json')))
    out = {}
    for i, sc in enumerate(scenarios, 1):
        mac = f"{MAC_PREFIX[sc['type']]}:aa:bb:{i:02x}"
        sc['mac'] = mac
        stmts = ['USE asterisk;', 'TRUNCATE nss_conf;', 'TRUNCATE phones;', 'TRUNCATE features;',
                 'TRUNCATE companys;', 'TRUNCATE customringtones;']  # TRUNCATE, not DELETE: reused rows come back in reverse
        for c in sc['companies']:
            stmts.append(f"INSERT INTO companys (company,cdr,mcastport) VALUES ({sql_quote(c['company'])},{c['cdr']},{sql_quote(c['mcastport'])});")
        stmts.append(f"INSERT INTO phones (mac,description,owner,type,code,GMT,ringtone) VALUES ({sql_quote(mac)},'x','UNASSIGNED',{sql_quote(sc['type'])},{sql_quote(sc['code'])},{sc['gmt']},{sql_quote(sc['ringtone'])});")
        for f, v in sc['features']:
            stmts.append(f"INSERT INTO features (mac,type,feature,initval) VALUES ({sql_quote(mac)},{sql_quote(sc['type'])},{sql_quote(f)},{sql_quote(v)});")
        for r in sc.get('customringtones', []):
            stmts.append(f"INSERT INTO customringtones (mac,name,filename) VALUES ({sql_quote(mac)},{sql_quote(r['name'])},{sql_quote(r['filename'])});")
        for ln in sc['lines']:
            stmts.append("INSERT INTO nss_conf (name,password,mailboxes,callerid,accountcode,mac,line) VALUES "
                         f"({sql_quote(ln['ext'])},{sql_quote(ln['secret'])},{sql_quote(ln['mailbox'])},{sql_quote(ln['callerid'])},{sql_quote(ln['cdr'])},{sql_quote(mac)},{ln['line']});")
        mysql('\n'.join(stmts))

        for d in ROOTS:
            shutil.rmtree(d, ignore_errors=True)
            os.makedirs(d)
        if os.path.exists(CONF):
            os.remove(CONF)
        shutil.rmtree(ASSET_DIR, ignore_errors=True)
        os.makedirs(ASSET_DIR)
        for asset in sc.get('assets', []):
            open(asset, 'w').close()

        # The same two calls OpDesk's bridge makes after saving a phone.
        php = ('chdir($argv[1]); include_once "./PhoneConfigs.php"; '
               'CreatePhoneConfigs($argv[2]); EditAssocConfigs($argv[2]);')
        subprocess.run(['php', '-d', 'short_open_tag=1', '-d', 'display_errors=stderr', '-d', 'error_reporting=0',
                        '-r', php, '--', a.php_dir, mac], check=True, stderr=subprocess.DEVNULL)

        files = {}
        for d in ROOTS:
            for dp, _, names in os.walk(d):
                for n in names:
                    p = os.path.join(dp, n)
                    files[p] = sanitize(open(p, encoding='utf-8', errors='surrogateescape', newline='').read())
        if os.path.exists(CONF):
            files[CONF] = sanitize(open(CONF, encoding='utf-8', newline='').read())
        out[sc['id']] = {'mac': mac, 'files': dict(sorted(files.items()))}
        print(f"{sc['id']}: {len(files)} files")
    with open(os.path.join(HERE, 'scenarios.json'), 'w') as f:
        json.dump(scenarios, f, indent=1)
    with open(os.path.join(HERE, 'expected.json'), 'w') as f:
        json.dump(out, f, indent=1, sort_keys=True)
        f.write('\n')


if __name__ == '__main__':
    main()
