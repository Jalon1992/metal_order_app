# Metal Orders

A web app for ordering shed metal and trim from suppliers.

- **Admin back end:** shed styles → sizes → metal panel and trim lists (length + qty), bulk CSV upload/export, suppliers, users, colors & finishes, company info, PO numbering, email settings.
- **Ordering:** pick a style and size, and the metal and trim list fills in (you can still edit it). Then pick the supplier, color, trim color and finish, preview the PDF purchase order, and click **Place order**. The PO gets the next number, the PDF is saved, and it's emailed to the supplier with the PDF attached.
- **History:** every placed PO keeps its original PDF. Search, filter, view, download, resend, mark received/cancelled, or copy it into a new order.
- **Reports:** order counts, pieces and linear feet by month, supplier, style/size, color/finish, user and part. Export to CSV.
- **Email:** any SMTP provider (Microsoft 365/Outlook, Google Workspace, Yahoo, Zoho, GoDaddy, your web host, SendGrid, Mailgun, Brevo, SES…) or the Resend HTTPS API.

Stack: Node.js 18+, Express, PostgreSQL, EJS, PDFKit, Nodemailer. Tables are created automatically on startup.

---

## Deploy on Railway

1. Put this folder in a GitHub repository.
2. In Railway: **New Project → Deploy from GitHub repo** and choose the repo.
3. In the same project: **New → Database → PostgreSQL**.
4. Open the app service → **Variables** and add:
   | Variable | Value |
   |---|---|
   | `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` (reference the Postgres service) |
   | `SESSION_SECRET` | a long random string |
   | `NODE_ENV` | `production` |
   | `ADMIN_EMAIL` | your login email |
   | `ADMIN_PASSWORD` | your first password |
   | `TZ` | e.g. `America/New_York` (optional) |
5. **Settings → Networking → Generate Domain** to get a public URL.
6. Sign in, open **Admin**, and work through the setup checklist.

PDFs are stored in Postgres, so you don't need a Railway volume. Back up the database to back up everything.

### Email on Railway

Railway only lets **Pro** plans send over SMTP. Trial, Free and Hobby plans block outbound SMTP. If you're on one of those plans, use either:
- **Resend** (Admin → Settings → Email → Provider: *Resend*). Verify your domain at resend.com, paste the API key, and set the From address to that domain. Or
- Upgrade to Pro and use your normal provider's SMTP.

Common SMTP settings:
| Provider | Host | Port | Notes |
|---|---|---|---|
| Microsoft 365 / Outlook | smtp.office365.com | 587 | SMTP AUTH must be enabled for the mailbox |
| Google Workspace / Gmail | smtp.gmail.com | 587 | Use an App Password |
| Yahoo | smtp.mail.yahoo.com | 465 (SSL) | Use an App Password |
| Zoho | smtp.zoho.com | 465 (SSL) | |
| GoDaddy (M365) | smtpout.secureserver.net | 465 (SSL) | |
| SendGrid | smtp.sendgrid.net | 587 | user `apikey`, password = API key |

After saving, use **Send test email** on the Settings page.

---

## Loading metal & trim lists

**Admin → Import / export → Upload CSV** (Excel or Google Sheets: save/download as CSV):

```csv
style,size,type,part,length,qty
Lofted Barn,10x12,metal,29ga PBR roof panel,12' 6",14
Lofted Barn,10x12,metal,29ga PBR wall panel,8' 0",24
Lofted Barn,10x12,trim,Ridge cap,10' 6",2
Lofted Barn,10x12,trim,Pancake screws (bag of 250),,2
```

- `type` is `metal` or `trim`.
- `length` accepts `12' 6"`, `12'6"`, `150"`, `12.5'`, `10 ft 6 in`, fractions like `6-1/2"`, or a plain number. On upload you choose whether plain numbers mean inches or feet. Leave it blank for items like screws.
- Styles and sizes are created automatically. **Replace** mode overwrites the lists for the sizes in the file. **Add** mode appends to them.
- **Export all materials** downloads the same format, so you can edit in a spreadsheet and re-upload.

You can also edit any size by hand (Admin → Styles → style → size), or copy one size's list into another and adjust it.

## Roles
- **Admin:** everything, including the back end.
- **User:** create and place orders, view order history and reports, change their own password.

## Run locally
```bash
npm install
cp .env.example .env   # set DATABASE_URL to a local Postgres
export $(grep -v '^#' .env | xargs) && npm start
```
Open http://localhost:3000.
