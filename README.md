# BccEcho

Like an automatic, silent BCC on every email: keeps a copy of every email you receive and send in Gmail in a Yahoo Mail inbox. It runs as a Google Apps
Script inside your own Google account: no server, no laptop, no passwords stored, free.

## Why not Gmail's own forwarding?

Gmail forwarding keeps the original sender, so Yahoo checks the *sender's* domain. Many senders don't sign
their mail with DKIM, and Yahoo bounces those forwards:

```
550 5.7.9 Yahoo requires this sender to authenticate with DKIM. SPF alone is not sufficient.
```

You can't fix other people's domains. This script re-sends each email **from your Gmail account**, which
Gmail signs, so Yahoo accepts every copy.

## What each copy contains

- Subject `[Gmail backup] <original subject>`
- A From / To / Cc / Bcc / Reply-To / Date block, then the original body (HTML or plain text)
- The original attachments and inline images
- `original.eml`: the untouched original message, which any mail program can open

If a copy would go over Gmail's 25 MB limit, `original.eml` is left out first, then the attachments. The copy
then says what was left out, and the weekly report counts it as partial.

## Setup (5 minutes)

1. **Turn off Gmail's own forwarding to Yahoo** (Settings → Forwarding and POP/IMAP), and any filter that
   forwards to Yahoo. `install` refuses to start while forwarding is on, or every email would arrive twice.
2. Get the code into your Google account. Pick one:
   - **One click (easiest):** open the
     [BccEcho template](https://script.google.com/d/1BNXS5DQz4bAetixRYiBvQDNmOnpxM4JdyrIfEVueiepWIvdg9qMR6TyR/edit),
     click **Overview** (ⓘ in the left bar), then **Make a copy** (top right). Open your copy.
   - **From this repo, with [clasp](https://github.com/google/clasp)** (Google's command-line tool for Apps
     Script). First turn on the Apps Script API at
     [script.google.com/home/usersettings](https://script.google.com/home/usersettings), then:
     ```
     npm install -g @google/clasp
     clasp login
     git clone https://github.com/sandeepyadav1478/BccEcho && cd BccEcho
     clasp create --type standalone --title BccEcho
     git checkout -- appsscript.json   # clasp create can replace it with a blank one
     clasp push --force
     ```
     Then open the new BccEcho project at [script.google.com](https://script.google.com).
   - **By hand:** [script.google.com](https://script.google.com) → **New project**. Paste `Code.gs` over the
     editor's `Code.gs`. Then Project Settings (gear icon) → tick **Show "appsscript.json" manifest file in
     editor**, and paste `appsscript.json` over it.
3. Project Settings (gear icon):
   - set **Time zone** to yours. The weekly report and the times shown use it.
   - under **Script properties** → **Add script property**: Property `YAHOO`, Value your Yahoo address →
     **Save script properties**. It lives here, not in the code, so updates never touch it.
4. Choose **install** in the function menu → **Run** → review and allow the permissions.

That's it. It runs every 10 minutes, and emails you a report every Monday around 9:00.

**Optional, in Yahoo:** add a filter for *Subject contains* `Gmail backup` → move to a folder.

## Gmail side panel (optional)

Deploy → **Test deployments** → **Install**, then reload Gmail. A backup icon appears in the right side
panel. It shows whether the backup is running, the last run, how many emails are waiting, and a
**Back up now** button. With an email open, it shows whether that email was backed up. Your Yahoo address is
shown masked (`na•••@yahoo.com`).

A test deployment is only visible to you. That is what you want for a personal tool: publishing an add-on
that reads mail needs a public Google Workspace Marketplace listing and Google's security review.

## Good to know

- **Daily limit:** a personal Gmail account can send to about 100 recipients a day. One is kept for the
  report, so about 99 emails a day get backed up, and anything over that waits until the next day.
- **Old mail:** only mail from install time onward is copied. `BACKFILL_DAYS` reaches further back, but
  every email uses one of the daily sends. For years of old mail, use Google Takeout instead.
- **Not copied:** spam, drafts, scheduled emails, chats, and bounce notices.
- **Labels:** each copied email gets the label `yahoo-backup`. It is hidden from the sidebar and the
  inbox list, but you'll see it on an open email. It is the script's memory, so don't delete it. Renaming
  it is fine. An email that fails 3 runs in a row gets `yahoo-backup-failed` and is listed in the report.
- **Your Sent folder:** the copies would clutter Sent, so they are moved to Trash.
- **Delivery:** a backup copy can arrive twice, but never silently goes missing. An email is labelled only
  after Gmail accepted its copy.
- **Google hiccups:** a temporary Google error ("server error, try again") is retried by the next run without
  emailing you. Google's failure email only comes if it lasts an hour, or right away for errors that need you,
  like a deleted label or a missing permission.
- **Stop:** run `uninstall`. **Start over** (only after deleting the labels): run `startOver`, then `install`.

## Updating

Your copy never changes by itself, on purpose: this script can read your whole mailbox, so it should only run
code you chose to install. Your Yahoo address, labels, start date and schedule are kept outside the code, so
an update never touches them.

**Pull the latest from GitHub with clasp.** One time: turn on **Google Apps Script API** at
[script.google.com/home/usersettings](https://script.google.com/home/usersettings), then:
```
git clone https://github.com/sandeepyadav1478/BccEcho && cd BccEcho
npx @google/clasp@3.4.1 login
echo '{"scriptId":"YOUR_SCRIPT_ID","rootDir":"."}' > .clasp.json
```
Your script ID is in Project Settings → **IDs**. (If you installed with clasp, skip the last line.)

Every update after that:
```
git pull && npx @google/clasp@3.4.1 push --force
```

**No computer?** Open the template and copy its `Code.gs` over yours.

If an update changes `appsscript.json` (new permissions), run `install` once to approve them.

## Permissions

The script asks for full Gmail access (`https://mail.google.com/`), because it needs to read the raw
original, add labels, and trash its own copies. It runs in your account, under your own Apps Script project,
and sends only to the `YAHOO` address you set. Nothing goes to any third party. Read `Code.gs` before you
run it: it is about 400 lines.

## Tests

`test.js` runs `Code.gs` against fake Google services: labels, quota, size limits, bounces, deleted
labels, the side panel, and more.

```
node test.js
```

Needs Node 18 or newer. No packages to install.

## License

MIT
