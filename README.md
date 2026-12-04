# ClassTracker

Code review scheduling and scoring for a class. It replaces Calendly and the score spreadsheet.

- **Professor (admin):** creates review rounds, picks which students are selected, manages the roster, sees the gradebook and exports CSV.
- **TA:** enters availability blocks, which are split into slots automatically. Sees their bookings, enters scores and feedback, marks no-shows.
- **Student:** sees only the rounds they're selected for. Books one slot and can cancel or reschedule until the cutoff. Sees their own score and feedback.

## How it solves the old problems

| Problem | Fix |
|---|---|
| Setting up Calendly every round | Create a round in one form. TAs add time blocks and slots are generated. |
| Students who weren't selected booking | Login is required. Only selected students can see or book a round, and the server enforces it. |
| Double booking | Database constraints: one booking per student per round, one student per slot. Picking a new slot *moves* the booking. |
| Students who never book | Automatic reminder emails 72h and 24h before the deadline. The round page shows who hasn't booked, and the gradebook shows "Never booked". |
| Last-minute cancellations | Students can't cancel or reschedule within the cutoff (default 24h, set per round). Only staff can. Every change is in the round's activity log. |
| The spreadsheet | Scores are entered on the booking. Gradebook view plus CSV export. |

### Emails sent
Invite or password reset · selected for a round · booking confirmation (student + TA) · cancellation (student + TA) · reminder to book (72h/24h before the deadline) · reminder of an upcoming review (24h before, student + TA) · score and feedback posted · no-show.

## Run it

```bash
npm install
cp .env.example .env   # for local use, defaults work; SMTP optional
npm start
```

Open http://localhost:3000. The first visit asks you to create the professor account. Then:

1. **Roster:** paste `email, name, role` lines (role = `student` / `ta` / `admin`). Everyone gets an invite link to set their password.
2. **Rounds → New round:** set the name, booking deadline, slot length and cancel cutoff.
3. On the round page, **select students** (checkboxes or "randomly pick N", which favours students with the fewest past reviews). Then click **Email selected students**.
4. TAs open **My reviews** and add availability.
5. Students book from the email link. TAs score afterwards. Check the **Gradebook**.

### Email setup
Any SMTP server works, for example a Gmail app password (`smtp.gmail.com`, port 465, `SMTP_SECURE=true`), SendGrid, Mailgun or your school's SMTP. Without `SMTP_HOST`, emails are not sent. They are recorded under **Admin → Emails** so you can test everything locally.

## Deploy for free (Render + Turso + cron-job.org + Gmail)

Total cost: $0. The site sleeps after about 15 minutes with no visitors. The first visit after that takes 30–60 seconds, and then it's fast. The reminder scheduler below also keeps it awake.

### 1. Database: Turso (free)
1. Sign up at https://turso.tech and create a database, for example `classtracker`. Pick a region near where you'll host.
2. Copy the database URL (`libsql://classtracker-<you>.turso.io`) and create a token. These go into `DATABASE_URL` and `DATABASE_AUTH_TOKEN`.
   - With the CLI: `turso db show classtracker --url` and `turso db tokens create classtracker`.
3. You don't need to create any tables. The app creates them on first start.

### 2. Email: Gmail app password (free, about 500 emails a day)
1. Turn on 2-Step Verification for the Google account.
2. Go to https://myaccount.google.com/apppasswords and create an app password.
3. You'll use these settings: `SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=465`, `SMTP_SECURE=true`, `SMTP_USER=<the gmail address>`, `SMTP_PASS=<16-char app password>`, `MAIL_FROM="ClassTracker <the gmail address>"`.

### 3. Hosting: Render (free)
1. Sign up at https://render.com with GitHub.
2. Click **New → Blueprint** and pick this repo. Render reads `render.yaml`.
3. Fill in the asked-for values:
   - `TIMEZONE`, for example `America/New_York`
   - `DATABASE_URL` and `DATABASE_AUTH_TOKEN` from Turso
   - the `SMTP_*` and `MAIL_FROM` values from Gmail
   - `BASE_URL`: you get the URL after the first deploy. Set it then and redeploy.
   - `SESSION_SECRET` and `CRON_SECRET` are generated for you.
4. Open the site and create the professor account. **Do this right away.** Whoever opens the site first becomes the admin.

### 4. Reminders: cron-job.org (free)
Free Render instances sleep, so an outside scheduler triggers the reminder emails:
1. Sign up at https://cron-job.org and create a job.
2. URL: `https://<your-app>.onrender.com/jobs/run?key=<CRON_SECRET>`. Copy the secret from Render → Environment.
3. Schedule: every 10 minutes.

Expected response: `{"ok":true,...}`. If you get `{"ok":false}`, the key is wrong.

### Backups
Turso keeps point-in-time history on the free plan. You can also download a copy with `turso db shell classtracker .dump > backup.sql`, or export the gradebook CSV at the end of each round.

### Other hosts
It's a normal Node app. On any host with a persistent disk (a VPS, Railway or Fly.io with a volume), you can skip Turso. Leave `DATABASE_URL` empty and it uses `data/classtracker.db`.

## Stack
Node 20+, Express 5, EJS server-rendered pages, libSQL/SQLite (local file or Turso), nodemailer.
