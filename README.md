# BccEcho

An automatic, silent BCC: every email you receive or send in Gmail is copied to a Yahoo Mail inbox. It runs
as a Google Apps Script in your own Google account. No server, no laptop, no stored passwords, free.

## Why not Gmail forwarding?

Forwarding keeps the original sender, so Yahoo checks the *sender's* DKIM and bounces mail from domains that
don't sign:

```
550 5.7.9 Yahoo requires this sender to authenticate with DKIM. SPF alone is not sufficient.
```

BccEcho re-sends each email **from your Gmail**, which Gmail signs, so Yahoo accepts every copy.

## What a copy contains

- Subject `[Gmail backup] <original subject>`
- A From / To / Cc / Bcc / Reply-To / Date block, then the original body
- The attachments and inline images
- `original.eml`: the untouched original, which any mail program opens

Over Gmail's 25 MB limit, `original.eml` is dropped first, then attachments. The copy says what was left out.

## Setup (5 minutes)

1. **Turn off Gmail forwarding to Yahoo** (Settings → Forwarding and POP/IMAP) and any forwarding filter.
   `install` refuses to start while it is on, or every email would arrive twice.
2. **Get the code**, either way:
   - open the [BccEcho template](https://script.google.com/d/1BNXS5DQz4bAetixRYiBvQDNmOnpxM4JdyrIfEVueiepWIvdg9qMR6TyR/edit)
     → **Overview** (ⓘ) → **Make a copy**, then open your copy.
   - or [script.google.com](https://script.google.com) → **New project**, paste `Code.gs`. In Project Settings
     tick **Show "appsscript.json" manifest file**, and paste `appsscript.json`.
3. **Project Settings** (gear icon):
   - **Time zone**: yours. The report and the times shown use it.
   - **Script properties** → **Add script property**: `YAHOO` = your Yahoo address → **Save**.
4. Function menu → **install** → **Run** → allow the permissions.

It now runs every 10 minutes and emails you a report every Monday around 9:00.
Optional: in Yahoo, filter *Subject contains* `Gmail backup` into a folder.

## Gmail side panel (optional)

Deploy → **Test deployments** → **Install**, then reload Gmail. The panel shows whether the backup runs, the
last run, emails waiting, a **Back up now** button, and whether the open email was backed up. A test
deployment is visible only to you. Publishing it for others needs a Marketplace listing and Google's security
review.

## Good to know

- **Daily limit:** Gmail allows about 100 recipients a day. One is kept for the report, so about 99 copies a
  day. The rest wait for the next day.
- **Old mail:** copied from install time on. `BACKFILL_DAYS` reaches back, but each email uses a daily send.
  For years of mail, use Google Takeout.
- **Not copied:** spam, drafts, scheduled emails, chats, bounce notices.
- **Labels:** copied emails get the hidden label `yahoo-backup`, the script's memory. Renaming it is fine;
  deleting it is not. An email that fails 3 runs in a row gets `yahoo-backup-failed` and is listed in the report.
- **Sent folder:** the copies are moved to Trash, so Sent stays clean.
- **Delivery:** a copy may arrive twice, but never silently goes missing. An email is labelled only after
  Gmail accepted its copy.
- **Google hiccups:** temporary Google errors are retried quietly. Google's failure email comes only if one
  lasts an hour, or at once for errors that need you, like a deleted label or a missing permission.
- **Stop:** run `uninstall`. **Start over:** delete the labels, run `startOver`, then `install`.

## Updating

Your copy never updates itself, on purpose: code that reads your mailbox should change only when you choose.
Your Yahoo address, labels and schedule live outside the code, so updates don't touch them.

One time (needs Node 20+): turn on **Google Apps Script API** at
[script.google.com/home/usersettings](https://script.google.com/home/usersettings), then:
```
git clone https://github.com/sandeepyadav1478/BccEcho && cd BccEcho
npx @google/clasp@3.4.1 login
echo '{"scriptId":"YOUR_SCRIPT_ID","rootDir":"."}' > .clasp.json   # Project Settings → IDs
```
Each update:
```
git pull && npx @google/clasp@3.4.1 push --force
```
If `appsscript.json` changed (new permissions), run `install` once to approve them. No computer? Copy the
template's `Code.gs` over yours.

clasp's login has broad access to your Apps Script projects and Google Cloud. `clasp logout` only deletes the
local copy; to revoke it, remove clasp at [myaccount.google.com/permissions](https://myaccount.google.com/permissions).

## Permissions

The main one is full Gmail access (`https://mail.google.com/`), needed to read the raw original, add labels
and trash its own copies. It runs in your account and sends only to your `YAHOO` address. Nothing goes to a
third party. `Code.gs` is one file: read it before you run it.

## Tests

`node test.js` runs `Code.gs` against fake Google services. Node 18+, no packages to install.

## License

MIT
