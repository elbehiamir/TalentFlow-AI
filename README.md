# TalentFlow AI

An AI-assisted applicant tracking platform for recruitment teams. Recruiters remain responsible for every hiring decision.

## Stack

- Frontend: React + Vite
- API: Node.js + Express
- Database: PostgreSQL
- SQL queries use parameters to avoid SQL injection.

## Implemented application features

- Candidate list, search and stage filter
- Create, edit and delete candidate records
- Create and pause/reactivate job openings
- Dashboard metrics and pipeline counts calculated from database records
- Activity log for candidate/job changes, workspace-user provisioning, administrator role/status changes and successful sign-in/sign-out events
- Administrator-only role changes between recruiter and hiring manager; every actual role change revokes all active sessions and is audited in the same PostgreSQL transaction
- CSV export of the currently filtered candidate list
- API validation for candidate and job fields, allowed stages/statuses, fit-score bounds and record IDs
- Explainable skill-coverage preview using exact normalized skill names; no hidden AI score or automatic hiring decision
- Authenticated, memory-only PDF CV text preview with strict size/page limits; no file or candidate data is persisted

The database starts empty. The dashboard does not invent candidate profiles or hiring statistics. Add records through the interface to see real data.

## Run locally

Requirements: Node.js 20+ and PostgreSQL.

### 1. Create the database

Open a terminal where PostgreSQL is available and run:

```bash
createdb talentflow_ai
```

If `createdb` is not available, use psql:

```sql
CREATE DATABASE talentflow_ai;
```

### 2. Configure and start the API

```bash
cd server
npm install
cp .env.example .env
```

Open `server/.env` and set `DATABASE_URL` to your local PostgreSQL username and password if you use one. Example:

```env
DATABASE_URL=postgresql://YOUR_POSTGRES_USER:YOUR_PASSWORD@localhost:5432/talentflow_ai
CLIENT_URL=http://localhost:5173
PORT=5000
DATABASE_SSL=false
JWT_SECRET=<output of openssl rand -hex 32>
BOOTSTRAP_ADMIN_EMAIL=admin@your-company.example
BOOTSTRAP_ADMIN_PASSWORD=<unique password of at least 12 characters>
```

Use your own administrator email and a unique password; never commit the populated `.env` file.

Then start the API:

```bash
npm run dev
```

On first startup, the API creates the required tables and indexes automatically. Check the connection at `http://localhost:5000/api/health`; the response should show `"database":"connected"`.

### 3. Start the frontend in a second terminal

```bash
cd client
npm install
npm run dev
```

Open `http://localhost:5173`.

## Authentication setup

The API requires an authenticated workspace session for recruitment data. Before starting the server:

1. Generate a private signing secret with `openssl rand -hex 32` and place the output in `JWT_SECRET` in `server/.env`.
2. Set both `BOOTSTRAP_ADMIN_EMAIL` and `BOOTSTRAP_ADMIN_PASSWORD` for the first startup. The initial password must contain at least 12 characters.
3. Start the API. It creates the first administrator only if that email is not already registered. It never resets an existing account's password.
4. Remove `BOOTSTRAP_ADMIN_PASSWORD` from the runtime environment after the administrator has been created.

There is no public registration endpoint. An administrator can create recruiter or hiring-manager accounts with the protected `POST /api/users` endpoint. Administrators can review accounts with `GET /api/users`, activate or deactivate recruiter/hiring-manager accounts with `PATCH /api/users/:id/status`, and change their role with `PATCH /api/users/:id/role`. Role changes are limited to recruiter and hiring-manager, revoke every active session, and are recorded in the same PostgreSQL transaction. Deactivation revokes every active session for that account in the same PostgreSQL transaction; existing cookies are rejected immediately and sign-in returns the same generic invalid-credentials response. Administrator accounts cannot be deactivated through this endpoint, preventing accidental loss of the final administrator. User passwords are stored as salted scrypt hashes. Sign-in creates an eight-hour, HttpOnly, SameSite=Lax cookie (Secure in production) and a corresponding row in PostgreSQL `auth_sessions`. Every protected request checks that the session row still exists, is not revoked and has not expired; the current role is loaded from the database. Logging out revokes only the current session in PostgreSQL before clearing the browser cookie, so a copied token stops working immediately. Deleting a user also deletes that user's sessions through the foreign key. Existing cookies issued before database-backed sessions are introduced must sign in again. Failed sign-in attempts are limited to 10 per client IP in a 15-minute window, with a `Retry-After` response when blocked. This limiter is in-memory and applies per API process; production deployments with multiple instances should replace it with a shared store such as Redis. When running behind a reverse proxy, configure Express `trust proxy` only for the known proxy hops so `req.ip` identifies the client safely; never trust arbitrary forwarded headers. The frontend and API should be deployed on the same site, and `CLIENT_URL` must match the frontend origin exactly.

For browser-session requests, every state-changing method (`POST`, `PUT`, `PATCH`, `DELETE`) must include an `Origin` header that exactly matches `CLIENT_URL`. Missing or mismatched origins are rejected with HTTP 403. Keep the frontend and API origin configuration aligned. Do not disable this check to accommodate a future mobile or server-to-server client; add a separately designed authentication mechanism for those clients.

Roles:
- **admin**: full access, including user provisioning, account activation/deactivation and deleting records; can review workspace-user and authentication audit events.
- **recruiter**: can view, create and update candidates and jobs, and read candidate/job activity only.
- **hiring_manager**: read-only access to recruitment records and dashboard data; the activity log is hidden.

Successful sign-ins, sign-outs and workspace-user provisioning are recorded in the same PostgreSQL transaction as the session or user change. Authentication and user-provisioning events are administrator-only. Activity filters accept an actor ID, event type, action and inclusive UTC date range; filter values are validated and SQL remains parameterized.

## Run backend tests

The backend uses Node's built-in test runner; no additional test framework is required.

```bash
cd server
npm test
```

## API routes

- `GET /api/health` (public health check)
- `POST /api/auth/login`
- `GET /api/auth/me`
- `POST /api/auth/logout` (requires a valid session and revokes it)
- `POST /api/users` (administrator only; creates recruiter or hiring-manager accounts)
- `GET /api/users` (administrator only; lists account status without password hashes)
- `PATCH /api/users/:id/status` (administrator only; activates/deactivates non-admin accounts and revokes sessions on deactivation)
- `PATCH /api/users/:id/role` (administrator only; switches recruiter/hiring-manager roles, revokes active sessions and records an audit event transactionally)
- `GET /api/dashboard` (authenticated)
- `GET /api/candidates?search=&stage=`
- `POST /api/candidates`
- `PATCH /api/candidates/:id`
- `DELETE /api/candidates/:id` (administrator only)
- `GET /api/jobs`
- `POST /api/jobs`
- `PATCH /api/jobs/:id`
- `DELETE /api/jobs/:id` (administrator only)
- `GET /api/activity?actorId=&entityType=&action=&from=&to=` (validated filters; administrators can review security events, recruiters see candidate/job activity only)
- `POST /api/matching/preview`
- `POST /api/cv/preview` (admin/recruiter only; multipart field `file`)

All routes except the health check and login require a valid session cookie. Role restrictions are enforced by the API, not only by the interface.

## Temporary CV PDF preview

The authenticated endpoint `POST /api/cv/preview` accepts one multipart PDF in the `file` field. Only administrators and recruiters can use it. Uploads are held in memory, limited to 5 MB and 5 pages, scanned through the ClamAV `clamd` INSTREAM protocol before parsing, and parsed in a disposable Node.js worker with a 12-second hard timeout, and are not written to disk or saved in PostgreSQL. Each parser worker has V8 heap limits of 128 MB old generation and 32 MB young generation, plus a 4 MB stack limit. Each API process admits at most two previews at a time before Multer buffers the upload; additional requests receive HTTP 503 with `Retry-After: 5`. Authorization is checked before acquiring a preview slot, and upload/parse failures release the slot. The response returns extracted text for a human to review; it does not create a candidate record. Image-only PDFs return `requiresOcr: true`; OCR is not implemented. Password-protected PDFs and files with obvious active-content or embedded-file markers are rejected.

The scanner requires `CLAMAV_HOST` and `CLAMAV_PORT` to point to a reachable ClamAV `clamd` service with INSTREAM enabled. Missing configuration, connection failures, timeouts and inconclusive scanner responses fail closed with HTTP 503; malware-positive files are rejected with HTTP 422. The scanner is defense-in-depth, not a PDF sanitizer. The worker is a separate JavaScript execution thread, not an operating-system security sandbox: its V8 resource limits do not cap total process or container memory, and PDF parsing still processes untrusted input. Focused HTTP-level tests cover the CV route's role checks, multipart constraints, upload-size limit, preview error mapping, concurrent-request admission and slot cleanup using a stub preview service. The concurrency cap is process-local; multi-instance deployments still need shared admission control. Do not use real candidate CVs: private persistent storage, malware scanning, OS/container-level parser sandboxing, consent and retention controls, and broader authentication/PostgreSQL integration tests are still required.

## Explainable skill matching preview

The preview endpoint accepts structured skill lists and returns matched, missing and additional skills:

```http
POST /api/matching/preview
Content-Type: application/json
```

```json
{
  "candidateSkills": ["React", "Node.js", "Accessibility"],
  "requiredSkills": ["React", "PostgreSQL", "Node.js"]
}
```

The percentage is calculated as `matched required skills / unique required skills × 100`, rounded to the nearest integer. Matching is case-insensitive and normalizes Unicode and whitespace, but it does not infer synonyms, skill proficiency, experience or seniority. Extra skills are reported separately and do not raise the percentage. The result is decision support only, not a hiring recommendation.

The preview uploads a PDF only for temporary text extraction; it does not store candidate details. It also suggests skills by matching text against a fixed keyword catalog using case-insensitive Unicode-aware boundaries and explicit aliases. Suggestions are shown for manual selection; overlapping terms prefer the longer phrase (for example, React Native before React), duplicates are removed, and no proficiency, experience, synonym or context inference is performed. The extractor is heuristic and can produce false positives or miss skills. Suggestions are not saved or used in matching until a recruiter manually selects them in the UI.

## Security and product boundaries

This is an early development foundation, not yet ready for real candidate personal data or production use. Password hashing, database-backed revocable sessions, HttpOnly cookies, API role checks, strict Origin checks for state-changing browser requests and an in-memory failed-login limiter are implemented. Private persistent CV storage, malware scanning, OS/container-level PDF parser sandboxing, consent and retention workflows, shared rate/concurrency limiting across API instances and production deployment review remain outstanding. PDF parsing currently runs in a disposable worker thread with a hard timeout and per-worker V8 heap/stack limits; these controls do not provide an OS-level sandbox or a total process memory ceiling. The temporary CV preview is memory-only and is not a production document-management feature. The Node test suite covers password/session primitives, the HTTP login/session/logout lifecycle with an in-memory session repository, request-origin validation, login throttling, input validation, deterministic skill matching and focused CV upload route HTTP behavior with a stub preview service. When `TEST_DATABASE_URL` is set, a PostgreSQL integration test creates an isolated temporary schema and verifies persisted login sessions, database-loaded role changes, logout revocation, expiry and stale-session cleanup. The workspace-user integration test also verifies administrator-only role changes, session revocation, re-login with the new role, and atomic audit events. A second PostgreSQL integration test exercises the authenticated recruitment API: admin provisioning, recruiter candidate/job CRUD, hiring-manager read-only access, forbidden mutations, activity visibility, applicant counts and the candidate-to-job foreign-key behavior. Both tests drop their schemas afterward; use only a disposable test database, never a production database. GitHub Actions provisions PostgreSQL 16 and runs both integration tests on every CI run. Without `TEST_DATABASE_URL`, the PostgreSQL integration tests are skipped. Use test records only until the remaining protections are in place.

TalentFlow AI is decision-support software. A fit score is not a hiring decision; recruiters must review job-related evidence and make decisions themselves.
