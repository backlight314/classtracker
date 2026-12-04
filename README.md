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
cp .env.example .env   # fill in SESSION_SECRET, TIMEZONE, BASE_URL, SMTP_*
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

### Deploying
It's one Node process plus one SQLite file (`data/classtracker.db`), so it fits any host with a persistent disk: Render, Railway or Fly.io with a volume, or a small VPS. Set `BASE_URL` to the public URL, set `COOKIE_SECURE=true` behind HTTPS, and back up the `data/` folder.

## Stack
Node 20+, Express 5, EJS server-rendered pages, SQLite (better-sqlite3), nodemailer.
