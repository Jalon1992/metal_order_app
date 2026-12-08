# Metal Orders

A web app for ordering shed metal and trim from suppliers.

- **Admin back end:** shed styles → sizes → metal panel and trim lists (profile/trim piece from dropdowns, length, qty, bend/pitch note), a trim drawing per size, bulk CSV upload/export, suppliers, users, a catalog of metal profiles, trim pieces, colors and finishes, company info, PO numbering, email settings.
- **Ordering:** pick a style and size, and the metal and trim list fills in (you can still edit it). Then pick the supplier, color and finish, preview the PDF purchase order, and click **Place order**. The PO gets the next number, the PDF is saved, and it's emailed to the supplier with the PDF attached.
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

### Who POs come from, and copying the main office
- **Send POs from** (Admin → Settings → Email): *the person placing the order* (default; their name and email are the sender) or *the company From address*.
  Sending as each person needs a mail service that allows those addresses: Resend with your domain verified (any address @yourdomain), or Microsoft 365 / Google Workspace where the account in Settings has "Send As" rights for each person. If the service refuses, the PO is sent from the company address as "Name via Company", with replies going to that person, and they're copied. The **Send test** button shows which will happen.
- **Copy the main office**: CC (default; the supplier sees it and reply-all reaches the office), BCC, or don't copy. The office address is the **Main office email** under Company.

---

## Loading metal & trim lists

**Admin → Import / export → Upload CSV**. Two layouts are recognized automatically.

### Template layout (Style, Size, MetalLengths, TrimDrawings)

One row per size with the measurements written out, e.g.

```
9 pcs. 51”
9 pcs. 33”
Denver Eave: 3 pcs. 10’   40 degrees
Ridge Cap: 1 pcs. 10’
           1 pcs. 12’
```

- Lines without a name are metal panels (lengths in inches) and get the metal profile you pick on the upload form.
- `Name: qty pcs. length` lines are trim pieces (lengths in feet). Text after the length (`40 degrees`, `/ 6/12 Pitch`, `on 3/12`) becomes the line's bend / pitch note. A name line with only a note (`Denver Eave: 6/12 Pitch`) applies it to the indented lines under it.
- A link in **TrimDrawings** is downloaded and attached to that size as its trim drawing. Re-importing the same file doesn't duplicate drawings.
- Style names that look like typos of a more common name (e.g. “Carraige House”) are merged into it; the result lists every merge.
- New profile and trim names are added to the catalog.

### Line-per-part layout (Excel or Google Sheets: save/download as CSV)

```csv
style,size,type,part,length,qty,note
Lofted Barn,10x12,metal,Metal Panel,51",9,
Lofted Barn,10x12,trim,Denver Eave,10',3,40 degrees
Lofted Barn,10x12,trim,Pancake screws (bag of 250),,2,
```

- `type` is `metal` or `trim`.
- `length` accepts `12' 6"`, `12'6"`, `150"`, `12.5'`, `10 ft 6 in`, fractions like `6-1/2"`, or a plain number. On upload you choose whether plain numbers mean inches or feet. Leave it blank for items like screws.
- Styles and sizes are created automatically. **Replace** mode overwrites the lists for the sizes in the file. **Add** mode appends to them.
- **Export all materials** downloads the same format, so you can edit in a spreadsheet and re-upload.

You can also edit any size by hand (Admin → Styles → style → size). Profiles and trim pieces are picked from dropdowns (managed under **Admin → Catalog**; “+ New …” in a dropdown adds one on the spot), and each line has a bend / pitch note. You can copy one size's list into another and adjust it.

## Trim drawings
Upload a PNG, JPG or PDF on a size's setup page (or import them from the TrimDrawings column). Sizes without a drawing are fine. When an order is for a size with a drawing, the order form shows it with an **Attach the trim drawing** checkbox. Attached drawings print on a page of the PO PDF (PNG/JPG) and go with the supplier email as files. Each placed order keeps its own copy, so changing a size's drawing later doesn't alter past orders.

## Trim drawing designer
On a size's setup page, **✎ Draw a trim** opens the designer:
- Click on the grid to place bend points (angles snap to 5°, lengths to 1/8"), or type exact leg lengths and bend angles in the table. The bend angle is the inside angle between legs (90° = square); L / R is the turn direction.
- Add a closed or open hem to either edge, mirror or rotate the profile, and flip which side gets the color.
- Stretch-out (girth) is calculated as you draw.
- Tick **Use this drawing for every size of …** to put it on all sizes of the style. Editing it later updates every size that shares it.
Designed drawings are saved as PNGs like uploaded ones and can be reopened and edited.

## Custom orders
**Custom order** (top menu) builds a PO that isn't tied to a shed style: pick products from the catalog (metal profiles and trim pieces), type lengths and quantities, and draw any custom trims with the same designer. Each drawn trim gets an order line automatically (named after the drawing, with its stretch-out in the note). Drawings print on the PO and go with the email, and are kept with the order.

## Ship-to addresses
Save delivery locations under **Admin → Ship-to addresses** (name, address, on-site contact, phone, delivery notes) and mark one as the default. Every order form has a **Ship to** dropdown with the saved addresses plus **One-time address…** for anything else. The chosen address is printed on the PO. Each user can have their own **default ship-to** (set by an admin on the user's page, or by the user under **My account**); their order forms start on it, and anyone without one uses the company default.

## PO numbers
POs are numbered automatically (prefix and next number under Admin → Settings). On the preview page the PO number box shows the next number; type over it to use your own. Duplicates are refused, and using your own number doesn't use up the next automatic one. Admins can correct the PO number on a placed order from its page, which rebuilds the PDF (use **Resend email** to send the corrected copy).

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
