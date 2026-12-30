# AGENTS.md

## Cursor Cloud specific instructions

### Running the backend

- `npm run dev` starts nodemon on port 5000.
- Requires PostgreSQL with a `studentapp` database. Configure via `DATABASE_URL` in `.env`.
- Run `npm run init-db` once to apply `schema.sql`, then manually add missing columns (see below).
- **Cursor Cloud VM (no Docker):** PostgreSQL 16 is installed on the host. Start it with `sudo service postgresql start` (this environment has no systemd). Use `DATABASE_URL=postgresql://postgres:postgres@localhost:5432/studentapp` if you create `.env` from `.env.example`. Copy `.env.example` → `.env` and set `EXPOSE_RESET_CODE=true` / `SCHOOL_MAIL_ENABLED=false` for frictionless local dev.

### Database schema fragmentation

The schema is split between `schema.sql` and runtime `CREATE TABLE IF NOT EXISTS` / `ALTER TABLE` in route files. After `init-db`, you may need:
```sql
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT;
ALTER TABLE schools ADD COLUMN IF NOT EXISTS email_domain TEXT;
ALTER TABLE schools ADD COLUMN IF NOT EXISTS welcome_message TEXT;
```

### Class behavior points (Students tab)

- API: `routes/class_points.js` — `GET /api/classes/:classId/classroom`, `POST .../points`, groups, undo, reset.
- Tables: `class_point_events`, `class_groups`, `class_group_members` (`lib/classPointsSchema.js`, ensured at startup).
- Production verify: `GET /api/health` → `features.classroom_points: true`; `GET /api/classes/1/classroom` without token → **401** (not 404).

### Student achievements & Hall of Fame

- Tables: `student_achievements`, `student_displayed_titles`, `achievement_feed`, `achievement_reactions` (`lib/achievementsSchema.js`).
- Awards on solo/group quiz submit (`lib/achievementEngine.js`). Nine titles in `lib/achievementCatalog.js`.
- **Inside group:** feed + reactions `GET /api/classes/:classId/groups/:groupId/achievements`; crown picker in team UI.
- **Outside group:** worn crown only — `PUT /api/classes/:classId/achievements/displayed-title`, shown on leaderboard/profile.
- Production: `GET /api/health` must include `student_achievements: true`; `GET /api/classes/1/achievements/displayed` → **401** without token (not **404**).

### Auth

- JWT payload: `{id, role}` — does NOT include `school_id`.
- `resolveSchoolForAccount` in `routes/admin.js` fetches `school_id` from the DB when not in the JWT.
- Roles: `student`, `teacher`, `head_teacher`, `admin`, `parent`.

### Quiz share & note share (colleagues)

- Teachers/HT: `POST /api/quiz-teacher-shares/from-class/:classId/quizzes/:quizId` and `POST /api/note-teacher-shares/from-class/:classId/notes/:noteId` — same-school verified teachers only; recipient accepts via inbox (`GET /api/*/inbox`, `PUT /api/*/:id/accept`).
- Student leaderboard privacy: `GET /api/classes/:classId/leaderboard` returns `{ student_view, top_student, entries }` for students (only #1 + own row).

### Parent invites

- Teachers/HT: `POST /api/parent/students/:studentId/parent-link` (requires manage access to a class the student is in).
- `GET /api/parent/invitable-students` — student list for dashboard picker.
- Students: **GET or POST** `/api/auth/parent-invite`, `/api/student/parent-invite`, `/api/parent/my/parent-invite` (returns `invite_link`, `token`, `student_name`).
- Production (`studentapi.umunsi.com`) must match `main`; after VPS deploy, `POST /api/auth/parent-invite` without token should return **401**, not **404**.

### Composition status (7-day “C. Status”)

- `GET /api/composition-status/mine` — student active status + viewers.
- `GET /api/composition-status/pickable-shares` — approved compositions to publish.
- `POST /api/composition-status` body `{ share_id }` — publish (requires approved `student_shares` composition).
- `GET /api/composition-status/class/:classId` — teachers; `GET /api/composition-status/school` — staff with `school_id`.
- `POST /api/composition-status/:id/view` — record view (not owner).

### Production deploy verification

After Hostinger Browser SSH deploy, `curl -s https://studentapi.umunsi.com/api/health` must **not** show build `575e567…`. Inyandiko must return **401**, not **404**:

```bash
curl -s https://studentapi.umunsi.com/api/health
curl -s -o /dev/null -w '%{http_code}\n' https://studentapi.umunsi.com/api/classes/inyandiko/dashboard
```

If the build hash is unchanged, re-run (paste full output when asking for help):

```bash
curl -fsSL https://raw.githubusercontent.com/Kwizera250232/Teacher-s-App-backend/main/scripts/cloudpanel-deploy.sh | bash
```

Do **not** use only `pm2 restart studentapi` — orphan Node processes on port **3005** can keep serving old code.

### Production API deploy (VPS)

**Guest marks / Class Now / parent invite / Inyandiko** need current `main` on the VPS. If `GET /api/classes/inyandiko/dashboard` or `GET /api/classes/1/guest-marks` returns **404**, run `scripts/hostinger-terminal-deploy.sh` on the server — **not** only `pm2 restart studentapi` (see `scripts/restart-production-api.sh`).

**SSH host-key fingerprints:** Direct SSH to **`93.127.186.217`** should show `SHA256:xoSMmuoeTK+…` (ED25519) or `SHA256:UKTrE1yKO7…` (RSA). If Hostinger hPanel **Browser SSH** shows `SHA256:jYsWizDft9Sm+hAuCTR9zWtpWeehF5XLunkPQPf/IBo`, that is Hostinger’s gateway — run the deploy one-liner **inside that browser terminal**, not via the raw IP fingerprint. A fingerprint is **not** an SSH private key; GitHub `SSH_PRIVATE_KEY` must be a full PEM file.

### Production API deploy (no GitHub SSH secrets)

Manual on VPS (`93.127.186.217` / CloudPanel): Hostinger one-liner (pull + restart + verify):

```bash
curl -fsSL https://raw.githubusercontent.com/Kwizera250232/Teacher-s-App-backend/main/scripts/cloudpanel-deploy.sh | bash
```

(Same as `hostinger-terminal-deploy.sh`.) Finds the API folder via port **3005** / pm2, hard-syncs `main`, restarts — no dependency on old `git-sync-main.sh`.

**Vercel** (`student.umunsi.com`): deploys from `Teacher-s-App-frontent` `main` (or `bash scripts/sync-student-web-to-frontend.sh` from backend repo). **API VPS** must be updated separately; GitHub Actions needs `SSH_PRIVATE_KEY` or run the Hostinger script above.

**Class Moments upload:** `POST /api/class-moments` requires `momentPhotosMiddleware()` (with `()`) in `routes/class_moments.js` — without it uploads hang.

After deploy, these must return **401** without a token (not **404**): `POST /api/auth/parent-invite`, `POST /api/parent/my/parent-invite`, `GET /api/composition-status/mine`. If students see “server update” or parent invite “insufficient role”, production is still on an old build.
- Invite URLs use request `Origin` when allowed, else `FRONTEND_URL` (default `https://student.umunsi.com`).
- Signup: `/invite?parent_token=...` → `POST /auth/register` with `parent_token`; parents use Gmail/Yahoo/Outlook-style emails.

### School join & parent comms

- Teachers only: `POST /api/admin/request-school` → HT `PUT /api/admin/school-requests/:id/approve`.
- `POST /api/parent/notify` and school announcements: in-app notify + chat (`context_json` with school/child); optional `also_email`.
- Child summary: `GET /api/parent/children/:id/summary?period=today|week|term|all`.

### Quiz share & guest accounts

- Teachers/HT: `POST /api/classes/:classId/quizzes/:quizId/share` → `share_url` on `FRONTEND_URL` (`/quiz/share/:token`).
- Public preview: `GET /api/public/quizzes/:token`.
- Guest signup: `role: guest`, `guest_email_local` → `name@guest.umunsi.com`; optional `quiz_share_token` grants `guest_class_access`.
- Guest API: `/api/guest/hub`, `/api/guest/profile`, `/api/guest/classes/:classId/{announcements,notes,homework,quizzes}`, `/api/guest/claim-share`; take quiz via class quiz routes; `is_guest` attempts excluded from leaderboards.
- Claiming a share unlocks **all classes** owned by that class’s teacher (all their quizzes). Admin: `GET /admin/guests`, suspend/delete guests.

### No test suite

`npm test` runs a small smoke script. Manual API testing or frontend UI testing is used for verification.

### Web Push (installed PWA)

- Requires `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` in `.env` (generate: `npm run generate-vapid`).
- Endpoints: `GET /api/pwa/vapid-public-key`, `POST /api/pwa/push-subscribe` (auth), `DELETE /api/pwa/push-subscribe`.
- Push fires on class uploads (homework, notes, quizzes, announcements, feed media, class moments) and parent/teacher alerts.
- Production: add the same VAPID vars on the VPS **and** restart pm2 after deploy.

### Today's Class Moments (Class Now)

- Teachers/HT: dashboard tab **Class Now** — post 1–10 photos + description per class (`POST /api/class-moments`, multipart `photos`).
- Parents/students: home hero card + feed (`GET /api/class-moments/feed`, `GET /api/class-moments/preview`).
- Notifications: `parent_notifications` (type `class_moment`) + `user_notifications` for students; browser alerts via polling preview.
- Tables: `class_moments`, `class_moment_images`, `class_moment_reads`, `user_notifications` (`lib/classMomentsSchema.js`).
- Mark parent notifs read: `PUT /api/parent/notifications/read-by-moment/:momentId`.

### Parent hub API (mounted at `/api/parent` alongside `parent_portal`)

- `routes/parent_hub.js` — hub overview, child summary, school announcements, parent notify, HT add teacher.
- Schema helpers in `lib/parentHub.js`; messaging policy in `lib/messagingAccess.js`; in-app homework reminders in `lib/parentReminders.js` (runs on `GET /parent/hub`).
- JWT is enriched with `school_id` on every authenticated request (`lib/enrichUser.js` via `middleware/auth.js`).
- School admin routes are under `/api/admin/*` (not `/api/school/*`).
- School join requests: only `teacher` role may use `POST /api/admin/request-school` (not head_teacher).
- Local Postgres: `docker compose up -d` in backend repo; `npm test` runs module smoke tests.

### Email rules

- **Teachers / head teachers:** `school_email_local` → `name@schoolslug.mail.umunsi.com` (when `SCHOOL_MAIL_ENABLED=true`). Real address for **UClass login**, **in-app Chats**, and **external sites** (Cursor, etc.). Inbound mail forwards to verified personal Gmail/Yahoo/Outlook (`POST /api/auth/school-mail/send-code` + `confirm-code`).
- **Mail:** `lib/schoolMail.js`, `routes/mail.js` (Mailgun inbound `POST /api/mail/inbound`). Requires SMTP + Mailgun DNS on `SCHOOL_MAIL_BASE_DOMAIN`.
- **Students:** Gmail or school domain; **Parents:** personal providers only.
- **CLI:** `npm run check-email -- user@gmail.com`

### Intelligent Report Card Generation (school Word templates)

- Routes: `routes/report_cards.js` mounted at `/api/report-cards` (staff `requireRole('teacher','head_teacher','admin')`, HT/admin for writes).
- Schema: `lib/reportCardSchema.js` (`ensureReportCardSchema()` at startup) � `report_card_templates`, `report_template_versions`, `report_template_mappings`, `school_grading_configs`, `reporting_periods`, `report_card_jobs`, `generated_report_cards`, `report_card_comments`, `report_card_audit_log`. Tenant isolation via `school_id` on every row.
- Engine libs: `lib/docxEngine.js` (`{{placeholder}}`, `{{#subjects}}�{{/subjects}}` / `{{#each}}` loops, table-row cloning, label-line fill), `lib/docxTemplateAnalysis.js` (detects placeholders/labels/tables + suggests mappings), `lib/gradingEngine.js` (grade boundaries, CAT/exam weights, annual term weighting; missing marks ? zero), `lib/reportData.js` (per-student snapshot from `cat_marks`/`exam_marks`/`cat_term_sheets`/`midterm_report_settings`), `lib/reportGenerator.js` (job runner + validation), `lib/pdfConvert.js` (LibreOffice `soffice` DOCX?PDF if installed), `lib/reportFields.js` (field vocabulary for the mapping UI).
- Generated files live OUTSIDE public `/uploads` (storage dirs under the repo root); downloads only via authenticated `GET /reports/:id/download?format=docx|pdf` and `GET /jobs/:id/download.zip|.pdf`.
- Flow: HT uploads `.docx` per report type (`mid_term`/`end_term`/`yearly`) ? mappings confirmed ? HT creates `reporting_periods` ? staff generate (class/selected students/whole school) ? per-student validation statuses (`ready`, `missing_marks`, `missing_comments`, `invalid_marks`, `calculation_error`, `template_mapping_required`) ? HT approves / approve-exception ? publish ? students `GET /my`, parents `GET /children/:studentId`.
- Health: `GET /api/health` ? `features.report_cards: true`. PDF availability flag in `GET /dashboard` (`pdf_available`).
- Engine tests (no DB needed): `node scripts/test-report-cards.js` ? 16 checks.
- Pin: `archiver ~7.0.1` — v8 dropped the callable `archiver('zip')` API and breaks `download.zip`.
- Headers/footers: docxtemplater renders only `word/document.xml`; scalar `{{field}}` tags in `word/header*.xml`/`word/footer*.xml` are filled by `fillHeaderFooterScalars` in `lib/docxEngine.js` (no loop support there).

### Attendance, leave & student departures (mounted at `/api/attendance`)

- Schema: `lib/attendanceSchema.js` (`ensureAttendanceSchema()` at module load in `routes/attendance.js`) — `attendance_sessions` + `attendance_records` (daily student roll, one session per class per day), `staff_attendance` (daily staff roll per school, marked by HT), `leave_requests` (teacher → HT workflow; `messages` JSONB thread; status `pending`/`approved`/`rejected`/`explanation`), and `class_members.departed_at`/`departure_destination`/`departure_note`/`departure_marked_by`.
- **Departed students** (`departed_at IS NOT NULL`) are excluded from every live roster via `cm.departed_at IS NULL` in classes.js / cat_marks.js / report_cards.js / reportData.js — marks and history stay. Undo via `POST /attendance/members/:memberId/return`.
- Student roll: `GET/POST /attendance/class/:classId/roll?date=` (manage access), `GET .../summary`, `GET .../departed`. Parents of students newly marked absent get a `parent_notifications` alert (type `attendance_absent`).
- HT: `GET /attendance/school/overview?date=` (per-class today + 3-day absent streaks = dropout early-warning), `GET/POST /attendance/staff/roll` (teachers on approved leave surface as `leave` automatically), `GET /attendance/leave/inbox`, `POST /attendance/leave/:id/decide` (`approved`|`rejected`|`explanation`), teacher replies via `POST /attendance/leave/:id/reply` (back to `pending`).
- Report card `attendance_present`/`attendance_total`/`attendance_percent` auto-fill from the roll in `lib/reportData.js buildReportData` when the teacher didn't enter days manually.
