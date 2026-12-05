# ClassTracker

Code review scheduling and scoring for classes. It replaces Calendly and the score spreadsheet. **Several classes run in parallel on one site**, each with its own roster, TAs, rounds and gradebook.

## Roles
- **Site admin:** the first person to sign in. Decides who counts as a professor, and can see every class.
- **Professor:** can create classes. Becomes the **instructor** of each class they create.
- **Per-class roles:** instructor, TA or student, set separately in each class. The same person can be a TA in CS 101 and a student in CS 201.
  - **Instructor:** creates rounds, picks which students are selected, manages the roster, sees the gradebook and exports CSV, and can run reviews like a TA.
  - **TA:** enters availability blocks, which are split into slots automatically. Sees their bookings, enters scores and feedback, marks no-shows.
  - **Student:** sees only rounds they're selected for. Books one slot and can cancel or reschedule until the cutoff. Sees their own score and feedback.

People in several classes switch between them from the dropdown in the header.

## How it solves the old problems

| Problem | Fix |
|---|---|
| Setting up Calendly every round | Create a round in one form. TAs add time blocks and slots are generated. |
| Students who weren't selected booking | Sign-in is required. Only selected students can see or book a round, and the server enforces it. |
| Double booking | Database constraints: one booking per student per round, one student per slot. Picking a new slot *moves* the booking. |
| Students who never book | Reminder emails 72h and 24h before the deadline. The round page shows who hasn't booked, and the gradebook shows "Never booked". |
| Last-minute cancellations | Students can't cancel or reschedule within the cutoff (default 24h, set per round). Only staff can. Every change is in the round's activity log. |
| The spreadsheet | Scores are entered on the booking. Gradebook for each class, plus CSV export. |

### Emails sent
Added to a class · selected for a round · booking confirmation (student + TA) · cancellation (student + TA) · reminder to book (72h/24h before the deadline) · reminder of an upcoming review (24h before, student + TA) · score and feedback posted · no-show. Subjects start with the class name, for example `[CS 101] Booked: …`.

### Join links
Each class can have a student link and a TA link (`/join/<code>`). Opening one and signing in adds you to the class with that role. Someone already in the class keeps their existing role. Set `ALLOWED_EMAIL_DOMAINS` so only school accounts can join. Without Google sign-in, people joining by link create a password account, and their email isn't verified, so set up Google sign-in before posting a link to a large class.

### Sign-in
- **Sign in with Google** (recommended): no passwords. The app lets someone in only if their Google email is on a class roster. Set `ALLOWED_EMAIL_DOMAINS=school.edu` to allow school accounts only.
- **Password login** always works as a fallback. When Google isn't configured, new people get a set-password link by email.

## Run it

```bash
npm install
cp .env.example .env   # for local use, defaults work; SMTP optional
npm start
```

Open http://localhost:3000. The first visit asks you to create the site admin account. Then:

1. **New class:** enter a name and term. Repeat for each class.
2. Add people to the class in one of two ways:
   - **Join link (easiest for big classes):** on **Roster**, click **Create student link** and post it in Google Classroom, Ed or CourseWorks. Students open it, sign in and are added. No emails are needed. There's a separate **TA link** too. Click **New link** if a link leaks, or tick **"Only let in people already on the roster"** to accept only emails you've uploaded.
   - **Upload:** paste `email, name, role` lines (role = `student` / `ta` / `instructor`) and optionally email everyone.
3. **Rounds → New round:** set the name, booking deadline, slot length and cancel cutoff.
4. On the round page, **select students** (checkboxes or "randomly pick N", which favours students with the fewest past reviews in that class). Then click **Email selected students**.
5. TAs open **My reviews** and add availability.
6. Students book from the email link. TAs score afterwards. Check the class **Gradebook**.

Other professors: the site admin adds them under **Site admin → Add a professor**, and they can then create their own classes. A co-instructor for a single class just needs to be on that class's roster with role `instructor`.

Between semesters: open the class's **Settings** and archive it. Scores stay viewable, but booking and reminders stop. Then create a new class for the next term.

### Email setup
Set `BREVO_API_KEY`, or any SMTP server (`SMTP_*`). With neither, emails are not sent. They are recorded under **Site admin → Email log** so you can test everything locally. Failed sends show the error there too.

## Deploy for free (Render + Turso + Brevo + cron-job.org)

Total cost: $0. The site sleeps after about 15 minutes with no visitors. The first visit after that takes 30–60 seconds, and then it's fast. The reminder scheduler below also keeps it awake.

### 1. Database: Turso (free)
1. Sign up at https://turso.tech and create a database, for example `classtracker`. Pick a region near where you'll host.
2. Copy the database URL (`libsql://classtracker-<you>.turso.io`) and create a token. These go into `DATABASE_URL` and `DATABASE_AUTH_TOKEN`.
   - With the CLI: `turso db show classtracker --url` and `turso db tokens create classtracker`.
3. You don't need to create any tables. The app creates them on first start.

### 2. Email: Brevo (free, 300 emails a day)
Render's free plan **blocks outgoing SMTP**, so Gmail's SMTP server can't be reached from it. Brevo sends over HTTPS instead:
1. Sign up at https://www.brevo.com. Use the email address you want to send from, e.g. `cscodereview@gmail.com`.
2. Go to **Senders, domains & dedicated IPs → Senders**. Make sure that address is listed and **verified**. If it isn't, add it and click the link Brevo emails you.
3. Go to **SMTP & API → API keys → Generate a new API key**. Copy it; this is `BREVO_API_KEY`.
4. Set `MAIL_FROM="CS Code Review <cscodereview@gmail.com>"`. The address must be the verified sender.

You don't need any `SMTP_*` variables with Brevo. On a host that allows SMTP, a Gmail app password works instead: `SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=465`, `SMTP_SECURE=true`, `SMTP_USER`, `SMTP_PASS`.

Emails from a free Gmail address sent through Brevo can land in spam at first, so tell students to check spam once and mark the email "Not spam". For better delivery, verify your own domain in Brevo.

### 3. Google sign-in (free)
1. Go to https://console.cloud.google.com, create a project, then open **APIs & Services → OAuth consent screen**. Choose **External**, fill in the app name and your email, and **publish** it. Only the basic email and profile permissions are used, so Google doesn't need to verify the app.
2. Open **Credentials → Create credentials → OAuth client ID → Web application**.
3. Under **Authorized redirect URIs**, add `https://<your-app>.onrender.com/auth/google/callback`. Add `http://localhost:3000/auth/google/callback` too if you want it working locally.
4. Copy the client ID and secret. These go into `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.
5. Optional: set `ALLOWED_EMAIL_DOMAINS=yourschool.edu` to allow school accounts only.

You can skip this step and add it later. Until then, everyone uses password login.

### 4. Hosting: Render (free)
1. Sign up at https://render.com with GitHub.
2. Click **New → Blueprint** and pick this repo. Render reads `render.yaml`.
3. Fill in the asked-for values:
   - `TIMEZONE`, for example `America/New_York`
   - `DATABASE_URL` and `DATABASE_AUTH_TOKEN` from Turso
   - `BREVO_API_KEY` and `MAIL_FROM` from step 2
   - `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `ALLOWED_EMAIL_DOMAINS` from step 3
   - `BASE_URL`: you get the URL after the first deploy. Set it then and redeploy.
   - `SESSION_SECRET` and `CRON_SECRET` are generated for you.
4. Open the site and sign in right away. **The first person to sign in becomes the site admin.**

### 5. Reminders: cron-job.org (free)
Free Render instances sleep, so an outside scheduler triggers the reminder emails. One job covers every class:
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
