# Provisioning (Admin → Provisioning)

Admin-only page for creating, editing and deleting extensions: PJSIP account, `nss_conf`
settings, voicemail, conference PIN and panel permissions. It does what PhoneManager's
"SIP users" page does, with the same tables.

## One-time database grants

The OpDesk database user already has SELECT/INSERT/UPDATE/DELETE on `asterisk.*`. PhoneManager
also keeps per-extension rows in the `phoneinfo` database, so grant only those tables:

```sql
GRANT SELECT, INSERT, UPDATE, DELETE ON phoneinfo.prefs    TO 'OpDesk'@'localhost';
GRANT SELECT, INSERT, UPDATE, DELETE ON phoneinfo.buddies  TO 'OpDesk'@'localhost';
GRANT SELECT, INSERT, UPDATE, DELETE ON phoneinfo.features TO 'OpDesk'@'localhost';
GRANT SELECT, INSERT, UPDATE, DELETE ON phoneinfo.findme   TO 'OpDesk'@'localhost';
GRANT SELECT, INSERT, UPDATE, DELETE ON phoneinfo.vmCIDs   TO 'OpDesk'@'localhost';
```

Without them, creating an extension fails when it writes `phoneinfo.prefs`, and the page
reports the database error.

## Phone files

When an extension that has a phone is saved or deleted, OpDesk runs PhoneManager's own
`CreatePhoneConfigs()` / `EditAssocConfigs()` from the command line to rebuild the files in
`/tftpboot`, `/var/lib/asterisk/phoneprov` and `/etc/asterisk/res_digium_phone.conf`.

| Setting (`backend/.env`) | Default | Meaning |
| --- | --- | --- |
| `PHONEMGR_DIR` | `/var/www/html/PhoneManager` | Where PhoneManager's PHP files live |
| `PHONEMGR_PHP` | `php` | The PHP binary to run |

If the files cannot be rebuilt, the database change still stands and the page shows a
warning with the reason. Save again after fixing it, or rebuild from PhoneManager.

## Rules the page enforces

- Extension: 3 or 4 digits (`phoneinfo.prefs.phone` is `varchar(4)`). It cannot be changed
  after creation.
- Name: up to 31 characters, no quotes or angle brackets (it is stored as `"Name" <ext>` in a
  40-character column).
- SIP secret, voicemail PIN and conference PIN are never sent back to the browser; a blank
  or masked value on edit means "leave it as it is".
- A failed create removes the rows it had already written.
