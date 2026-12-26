# Supply List: inventory management

An inventory management system for restaurants and other businesses. Staff record low stock from any phone on **one live stock list**. On order day the owner gets the order automatically, sorted by category and supplier. The owner also tracks suppliers, deliveries, spend and every change from the **Admin console**.

## Version 2: businesses register in the admin console

The app now starts from the **Admin console** (`/admin`). There is no PIN any more.

1. A new owner picks **Commercial** (restaurants, cafés, kitchens) or **Household** (coming soon).
2. Commercial opens a form: business name, owner first and last name, email, and a password of their choice.
3. The password must follow a strict policy, checked in the browser and on the server:
   - at least 12 characters (at most 128), with no spaces at the start or end;
   - a lowercase letter, an uppercase letter, a number and a symbol;
   - no character 4 times in a row;
   - none of the owner's name, email or business name;
   - no common password words.
4. On registering, the business gets a random **business ID** such as `Y5XG-FQKB`. It is shown to the owner, saved in `data.json`, and always visible in the console header and under **Order day & staff invite**. The owner then chooses to add staff **now** (copy or WhatsApp the invite link `/?join=ID`) or **later**.
5. Staff create their account on the home page with that business ID. Upper or lower case, with or without the dash, both work. Accounts made before version 2 are asked for the ID once after signing in.

6. Then: **Do you have your inventory list handy?** Upload it now, add items manually, or later.

### Add inventory

Admin console → **Add inventory** (also offered right after registering, and in a banner while the business has no items) gives two ways:

- **Upload a file**: an Excel workbook (.xlsx) or a CSV file, up to 5 MB and 5,000 rows. One item per row with a column for the item name; category, price and supplier columns are optional. The columns are found from their headings (for example *Item*, *Product* or *Description*; *Category*, *Group* or *Type*; *Price*, *Cost* or *Unit price*; *Supplier* or *Vendor*), even below a title row, and can be changed before saving. A preview marks each row New, Already on your list, or Repeated; untick any row. Items already on the list are skipped, or updated (category, price, supplier) when that box is ticked. A supplier name that is not on the list yet is added to Suppliers. Old .xls and Numbers files get a message saying how to save them as .xlsx or CSV. A CSV template can be downloaded from the page.
- **Add manually**: rows of item name, category, price and supplier; Enter jumps to the next row.

Imports show in **Activity**. Staff see the new items straight away.

Each business only sees its own staff, lists, items, suppliers, spend, report, activity and settings. Owner passwords are stored only as a salted scrypt hash. The owner session expires after 2 hours without use (`ADMIN_IDLE_MINUTES`). Wrong sign-ins and registrations are rate-limited. The `admin`/`admin` test account is retired.

`ADMIN_PIN` is no longer used and can be deleted from the host's settings. To give your business the archived version 1.0 item list, set `V1_BUSINESS_ID` to your business ID; **Manage items → Bring back** then works for that business.

## Look: brand colour, logo and dark mode

- **Brand.** In the admin console, *Settings → Brand & About*, the owner picks an accent colour (from a fixed set, all dark enough for white text) and can upload a logo. The logo is cropped to a 128 × 128 square in the browser before it is saved. Both show in the admin console and the staff app (buttons, the active tab, the logo next to the business name). Stored per business in `brandBy`; the demo business can't change it.
- **Light or dark.** `public/theme.js` (loaded in each page's `<head>`, so there is no flash) sets `html[data-theme]`. *Auto* follows the phone or computer; *Light* or *Dark* can be picked in the staff app's More menu, on the admin console's *Brand & About* page, and with the small icon on the sign-in and platform pages. The choice is kept on that device. The dark styles are the `html[data-theme="dark"]` rules in `style.css`, `home.css` and `platform.html`.
- **Category colours** come from one shared list in `public/appnav.js` (`catHue`, `catEmoji`), so a category has the same colour in the staff app, the admin console and the reports.

## Phone app: share sheet, camera and notifications

The Android and iPhone app is in its own repo, `supply-list-mobile`. It opens this site, and `public/native.js` lets the pages use the phone's own features when they run inside it. In a browser the same buttons fall back to what the browser can do.

- **Share:** the invite card and the shopping list (**📤 Share**) open the phone's share sheet. Where there is none, the text is copied instead.
- **Receipt photos:** **Delivery check** has a **📸 Receipts** card for each week. In the app, **📷 Take a photo** opens the camera or the photo library; in a browser, **📷 Add a photo** opens the file picker (or the camera on a phone).
  - Photos are shrunk on the phone (up to about 1800 px) and kept apart from the rest of the data: in the `receipt_photos` table with PostgreSQL, or in `DATA_DIR/receipts` otherwise. Backups don't include them.
  - Up to 20 photos per week per business. Only the business's owner can see them. They're locked in the demo account.
- **Notifications:** **🔔 Remind me** in the app registers the phone with Google (Android) or Apple (iPhone), and order-day reminders arrive as real notifications. Each platform starts working once its Railway variables are set:

| Variable | What it is |
|---|---|
| `FCM_SERVICE_ACCOUNT` | Android. In Firebase: Project settings → Service accounts → Generate new private key. Paste the whole JSON file's text. |
| `APNS_KEY` | iPhone. In Apple Developer: Keys → + → Apple Push Notifications service. Paste the `.p8` file's text. |
| `APNS_KEY_ID`, `APNS_TEAM_ID` | The key's ID, and your team ID (both shown in Apple Developer). |
| `APNS_BUNDLE_ID` | The app ID, e.g. `app.supplylist.mobile`. |
| `APNS_SANDBOX` | `1` while testing with apps run from Xcode; leave out for TestFlight and the App Store. |

## Email verification (archived)

Verifying owners' and staff emails before their account is made is saved on the branch `feature/email-verification`. It needs a domain of your own verified in Resend, so it is not in the app for now.

## Database (PostgreSQL)

Without a database, everything is saved in one file, `data.json`, on the Railway volume. With `DATABASE_URL` set, the app keeps everything in PostgreSQL instead:

1. In Railway, open the project → **+ Create** → **Database** → **PostgreSQL**.
2. Open this app's service → **Variables** → **+ New Variable** → name `DATABASE_URL`, value `${{Postgres.DATABASE_URL}}` (Railway offers it as a reference). It redeploys.
3. On that first start, the app copies everything from `data.json` into the database, and the deploy log says so. From then on, the database is the only place the app reads and writes. Keep the volume for a while anyway: `data.json` stays on it, untouched, as a copy of how things were.

In Railway's **Data** tab for the database:

| Table | What's in it |
|---|---|
| `businesses` | Each business: name, business ID (`code`), type, when it registered |
| `owners` | Each owner: email, first and last name, their business (`business_id`, and its business ID in `business_code`), last sign-in |
| `staff` | Each staff account: username, name, their business (`business_id`, and its business ID in `business_code`), suspended or not, last sign-in |
| `activity` | The activity log: one row per change or sign-in, with business, business ID, who, what and when |
| `app_data` | Everything else (items, lists, suppliers, deliveries), one row per kind |
| `backups` | The backups (see below) |

The `record` column of each row is what the app uses. Passwords are only ever stored as secure hashes. The app writes a change to the database a moment after it happens, and before Railway stops it for an update. If the database can't be reached when the app starts, the app stops with an error in the deploy log rather than run with nothing saved.

## Speed

- **Compressed answers.** Pages, styles and data are sent Brotli-compressed (gzip for older browsers): the main style sheet goes from 113 KB to 20 KB. Files the browser already has come back as "not changed" (ETag, 304) with no body. The app's own pages inside the phone app are sent plain, because Android's web view adds its bridge to them.
- **Data from memory, not Redis.** Everything is read from the app's memory; the database is only written to. Redis would add a network hop to reads that are already instant, so it isn't used.
- **Fewer database round trips.** Saving writes every changed row of a table in one statement (500 rows at a time) and removes rows in one statement, instead of one statement per row. 1,260 changed rows take at most 5 statements.
- **Pages, not everything at once.** Activity loads 50 entries at a time (100 on the platform page) with **Show older**; search and filters run on the server, so they still cover the whole history. Staff "Sent lists" load 10 at a time. The admin item list draws 100 rows at a time.
- **Typing doesn't flood the server.** Search boxes wait until typing pauses (200–300 ms).
- **Pictures load when needed.** Receipt photos are separate small thumbnails, loaded lazily and kept by the browser for a week.
- **No blank screens, no jumping.** Shimmering placeholders show while things load, sized like what replaces them; the week card's placeholder remembers its height on each screen size. Empty lists say what goes there and offer the next step.
- **Smooth moves.** Pages cross-fade (where the browser supports it) and tabs fade in; both are off with "reduce motion".
- **Never hangs.** The pages give up on a request after 15 s (60 s for photos) and say so. The server answers every request within 30 s (90 s for uploads, imports and backups) with "try again" if it can't, cuts off stuck connections, and gives each database statement at most 20 s. Calls to Google, Apple and Okta wait at most 10 s.

## Security

- **Passwords** are hashed with **Argon2id** (19 MiB memory, 2 passes: the OWASP setting), each with its own random salt. Accounts from before (scrypt) still sign in and are moved to Argon2id the first time their password is typed. A wrong username takes as long as a wrong password, so nobody can find out which accounts exist.
- **Sign-in cookies** are `HttpOnly` (page scripts can't read them), `Secure` (HTTPS only), `SameSite` (other sites can't use them), signed so they can't be changed, and named `__Host-…`, so only this exact site can set them. They run out after a while without use, and changing a password signs out everywhere.

- **Rate limiting.** Each address may make up to 600 reads, 120 changes and 600 page loads a minute (half a minute's worth at once), plenty for a whole kitchen on one Wi-Fi. Past that, the answer is 429 "please wait N seconds" (with `Retry-After`), so a bot can't swamp the app; everyone else carries on. The address used is the one Railway's proxy adds, which the sender can't fake. Sign-in and sign-up have their own, much stricter limits. Change the numbers with `RATE_LIMIT_READ`, `RATE_LIMIT_WRITE`, `RATE_LIMIT_PAGE`.
- **SQL injection.** Every value goes to the database as a parameter, never inside the SQL text, and table names can only come from a fixed list in the code. A test stores text like `'); DROP TABLE staff; --` and checks it comes back exactly as typed, with nothing dropped.
- **Keys stay on the server.** Settings such as `SESSION_SECRET`, `FCM_SERVICE_ACCOUNT` and `APNS_KEY`, the notification signing key and password hashes never appear in a page, script or API answer. A test checks 108 answers (signed out, as staff and as the owner). Errors never show stack traces or file paths. There are no keys in the code or its history, or in the phone app.

## Logs, tracing and speed

- **Structured logs.** On Railway every log line is one JSON object with `time`, `level`, `msg`, the `request_id` and `trace_id` of the request being answered, the `route`, `status`, how many `ms` it took and the `business` (its id). Railway's log viewer can filter on any of them, e.g. `@level:error` or `@route:/api/board`. Changes, errors, refusals and anything slower than 1 s get a line; ordinary reads don't. Passwords, cookies, tokens, keys and hashes are replaced with `[hidden]`, and email addresses with `[email]`. Each answer carries an `X-Request-Id`, and a server error tells the person a reference to quote. Script errors in people's browsers are sent to the log too ("Error in the page"), so problems on someone's phone show up without them reporting them. `LOG_LEVEL=debug|info|warn|error`; `LOG_FORMAT=text` for plain lines.
- **OpenTelemetry tracing.** Set `OTEL_EXPORTER_OTLP_ENDPOINT` (and usually `OTEL_EXPORTER_OTLP_HEADERS` with the service's key) in Railway, and each request is traced through the app: the request, every database statement and every call to Google, Apple and Okta, viewable in Grafana Cloud, Honeycomb, Jaeger or any OpenTelemetry tool. Log lines carry the `trace_id`, so a log line leads to its trace. Off (and costing nothing) without the setting. `OTEL_TRACES_SAMPLER_ARG=0.2` traces 1 in 5 requests.
- **Speed (p95).** The platform page's **⚡ Speed** tab shows, per kind of request, the typical time (p50), what the slowest 5% get (p95) and the slowest 1% (p99), for the last hour or 24 hours, with error counts, plus the 25 slowest requests of the day and which business they came from. Counted since the app last started.

## Changes show at once

Ticking a delivery, removing an item, deleting a receipt photo, ticking "bought" and editing items all show straight away and save in the background. If saving fails, the change is undone on screen with a message. The staff board works the same way and keeps changes made offline until the connection is back.

## Health check and rollback

`/healthz` answers `{"ok":true}` once the app has started, loaded its data and can reach its database (503 with the reason otherwise). `railway.json` tells Railway to wait for it: a new version only gets traffic once it's healthy, so a version that can't start never replaces the one that works, and the working one keeps running. If the app stops, Railway restarts it (up to 5 times).

## Several copies of the server (horizontal scaling)

With PostgreSQL, the app can run as several copies at once (Railway: **Settings → Deploy → Replicas**, or `numReplicas` in `railway.json`). Railway shares requests between them, and any copy can answer any request:

- **Signed in on every copy.** Sign-ins are signed cookies checked against the accounts in the database, not kept in one copy's memory. Logging out ends that sign-in on every copy (and on a phone that brings the old cookie back).
- **The same data everywhere.** Each copy keeps the data in memory for speed. A change is made one at a time across all copies (a PostgreSQL lock): the copy first fetches anything other copies changed, makes the change, and saves it before answering. Other copies hear about it from PostgreSQL within a moment. A page also tells the server the last change it saw, so it never sees older data after a change, whichever copy answers.
- **Shared limits.** Wrong passwords are counted in the database, so a bot can't get more guesses by landing on another copy. The general "too many requests" limit counts per copy.
- **Scheduled work happens once.** One copy (the leader) sends boards on order day, sends reminders, makes the daily backup and tidies the job queue. If it stops or crashes, another copy takes over within seconds.
- **Platform setup code.** A code printed by any copy works on every copy.
- **Speed tab.** Lists the copies running (and which is the leader), and shows their timings together.

Without a database there is one copy, as before (the data is in a file, which only one copy can use).

Railway can't run several copies of a service that has a volume attached. Once the data is in PostgreSQL the volume is only used for the old `data.json`, so it can be detached first (take a backup on the platform page before you do).

## Background jobs

Slow work runs in the background, so nobody waits for it: notifications to phones (order-day reminders and "Send a test"), the daily backup and "Back up now". The page answers at once and shows the result when the job is done (`GET /api/jobs/:id`).

With PostgreSQL the queue is the `jobs` table, shared by every copy: whichever copy is free takes the next job (`FOR UPDATE SKIP LOCKED`, so a job is never done twice). A failed job is tried again after 10 s, 20 s, 40 s, and so on. If it still fails, it's marked failed and can be tried again from the platform page (**Backups → Background jobs**). A job left half-done by a copy that stopped is put back in the queue after 5 minutes. Finished jobs are kept for 14 days. Without a database the queue is kept in memory.

## Managing staff in the admin console

Under **Who sent lists → Staff accounts**, the owner sees everyone in their business, suspended people included. They can:

- **＋ Add staff account** for someone who can't make their own (name, username, password).
- **Manage** a person to **reset their password**, **suspend** them (signed out, can't sign in, nothing deleted) or **reactivate** them, or **remove** them when they leave (their sent lists stay).

Each change shows in the business's Activity with the owner's name. An account suspended by Supply List support (from the platform page) can only be reactivated there. Moving someone to another business is done on the platform page.

## Platform page and backups

`/platform` shows every business on Supply List: its owner and their email, how many staff, items and lists it has, when it registered and was last active. It also lists every staff account. Both lists can be searched and downloaded as CSV (opens in Excel).

**Each business:** tap a business (or **Open →**) to see its name, business ID, who registered it and when, and its numbers. Then pick:

- **Manage accounts:** the owner, and every staff account, with **Manage** and **＋ Add staff account**.
- **Manage inventory:** every item by category, with price and supplier. Add, edit or remove items, and download it as CSV.
- **Orders:** what's on the board now, and every list sent, with its items.
- **Suppliers:** who they buy from.
- **Activity:** everything that happened in that business.

The **Activity** tab shows everything happening on every business, newest first: every change made in the staff app and the admin console, and every sign-in and sign-up. Search it, filter it by business or by kind (changes, or sign-ins and accounts), and download it as CSV. Changes made from the platform show up as "Supply List support".

**Managing staff:** on the Staff tab (or by tapping a business's staff count), **Manage** on any staff account lets you:

- **Reset password:** set a new one and tell them. They are signed out on every phone.
- **Move to another business:** they join that business, with the same username and password.
- **Suspend / Reactivate:** a suspended account is signed out and can't sign in; nothing is deleted, and nobody else can take the username meanwhile.
- **Delete account:** removed for good (type the username to confirm). Their sent lists stay with the business.

Each change shows in that business's Activity in the admin console, as "Supply List support". Staff accounts, with the business they belong to, are in every backup.

**Who can open it:** only the people who run Supply List, with their own **platform sign-in**. It is separate from restaurant owner accounts: an owner's sign-in never opens it, and the admin console doesn't link to it.

1. In Railway → Variables, set `PLATFORM_ADMINS` to your email (several, comma-separated). It can be any email, including one you also use for a restaurant; the passwords are separate.
2. After the redeploy, open Railway → the service → **Deployments** → latest → **Logs**, and find the line **Platform setup code: ABCD-EFGH**.
3. Open `/platform` → **Set up your sign-in**: your email, a strong password and that code.

Each setup code works once; a new one is written to the logs after it's used and at every restart. Forgot the password? Do step 3 again with the newest code: it sets a new password and signs out the old sessions. Taking an email off `PLATFORM_ADMINS` takes its access away. The platform signs you out after 30 minutes without use, and after 12 hours regardless.

**Backups:** a backup of all the data is made when the app starts and then once a day. The last 14 daily ones are kept, plus the last 10 made with **Back up now**. They are kept in the database when there is one, otherwise in a `backups` folder next to `data.json`. On the platform page's Backups tab you can:

- **Download** one (a `.json.gz` file). Do this now and then, to keep a copy outside Railway too.
- **Restore** one. Everything goes back to how it was then. A backup of how things are just before is made first, so a restore can be undone the same way.

## The admin/admin test account

A staff account with username `admin` and password `admin`, for trying the staff app. It is off until you set `TEST_ACCOUNT_BUSINESS_ID` to a business ID (for example `XZCV-S4BA`). It then belongs to that business only, and that business's admin console shows a warning while it is on.

Setting the variable to another business moves the account there and signs out anyone using it. Deleting the variable turns it off at the next restart. `NO_TEST_ACCOUNT=1` leaves it alone. A real account that is already called `admin` is never changed.

**Demo business.** Set `TEST_ACCOUNT_BUSINESS_ID=demo` instead, and `admin` / `admin` signs in to a separate **Demo Kitchen** business (made the first time, with sample items) in both the staff app and the admin console (type `admin` in the email box). The sign-in pages offer it ("Try the demo"). Because the password is public, staff accounts and settings (order day, reminders, WhatsApp, About) are locked in its admin console; the shopping list, inventory, suppliers, spend, report and activity can all be tried. Your real businesses are not affected. Deleting the variable turns the demo sign-in off at the next restart and signs out anyone using it (the Demo Kitchen data stays).

## Two restaurants: CB and KCE (version 1.0)

- **One shared item list.** Each item is ticked for CB, KCE or both (owner page → **Manage items**). Staff only see their restaurant's items. It starts with the 74 items from the KCE grocery list, used by both.
- **Staff** use one link. With Okta, their Okta group decides the restaurant (see below). Without Okta, they tap their restaurant the first time and the phone remembers it. Direct links `/cb` and `/kce` also work.
- **Owner page** has three views: **CB**, **KCE** and **Both combined**. The combined view adds everything up and shows each restaurant's share, for example *Chicken breast: 18 kg (CB 10, KCE 8)*. Ticking an item there ticks it for both.

## Home page and staff accounts

The home page (`/`) welcomes staff, shows how the app works, and has **Sign in** and **Create account**. After signing in, staff pick their restaurant (each card shows how many items are on its board and when order day is), and land on that restaurant's board. Their account name goes on everything they add.

- Passwords are stored only as a salted scrypt hash. Sign-in lasts 30 days; repeated wrong passwords are slowed down.
- On phones the shared list is the **Saved list** tab (Add items · Saved list · Sent; About is in the ☰ menu). Staff add things any day; it stays saved and shows when it will be sent. On computers it is the **Board** on the right.
- **STAFF_CODE**: when set, it is needed to create an account, so only your staff can register. Recommended.
- The owner page lists accounts under **Who sent lists → Staff accounts**, where you can reset a password or remove someone (that signs them out everywhere).
- **Board view (phones, Saved list tab only).** The saved list is grouped by category with a count on each. *Review* (the default) shows every item and its quantity two to a row, so the whole list fits on one phone screen; tap an item, or *Edit*, for − / + buttons, notes and Remove.
- **Suppliers** (admin portal → Suppliers). Add the people or shops you buy from, with a WhatsApp number, and pick a supplier for each item under Manage items. The shopping list can then be shown *By supplier*, with one WhatsApp message or copy button per supplier. Sorting items from an uploaded receipt is planned.
- **Much more than usual.** When an item's amount is at least 3 times what that restaurant usually orders (the median of its last 12 weeks, needing 2 weeks of history) and at least 3 more, it is marked "⚠️ usually N" in the staff app and the admin shopping list, and staff are asked to confirm before sending.
- **Delivery check** (admin portal → Delivery check). Mark each item Arrived, Short (how many came) or Missing. What did not arrive is added to that restaurant's next order board with a note; changing or clearing the mark takes it back off (unless that board was already sent).
- **Clear list** (admin portal → Shopping list). Removes every list staff sent for the chosen week, for the restaurant you're viewing (or both with "Both combined"). It asks first, showing who sent each list, and **Undo** brings them back for 10 seconds afterwards. Prices and receipts are kept. Shown in Activity.
- **Suppliers in the left panel.** Click **Suppliers** in the admin portal's left panel (or the staff app menu) to open the list of suppliers, each linking to its website to sign in and order (opens in a new tab): Restaurant Depot, Walmart (Walmart Business), Costco (Costco Business Delivery) and US Foods are there from the start. Change or add websites under Suppliers → Manage suppliers, where other large US suppliers (Sysco, Gordon Food Service, Performance Foodservice, Sam's Club, WebstaurantStore, Chefs' Warehouse) can be added with one tap.
- **Board as its own page.** On computers the board is no longer a fixed column on the right: open it from **🧺 Board** in the left panel (with the number of items), or by tapping the greeting card; "← Add items" goes back. While editing a sent list it stays on the right, next to the items. Phones keep their Saved list tab.
- **Ordering menu (staff app).** Everything about ordering is under **🛒 Ordering** in the left panel (the ☰ menu on phones), closed until tapped: add items, search, usual items, 📂 Categories (opens its own list), an item not on the list, last order's items; saved order, note for the owner, send, clear the board; sent orders & status, edit the last sent order (while it can still be changed, with the minutes left); change week.
- **Staff see what happened to their list.** Under Sent lists, every item shows ⏳ Waiting, 🛒 Bought (the owner ticked it on the shopping list), ✅ Arrived, ⚠️ Short (how many came) or ❌ Missing (added to the next order), from the delivery check. Each list shows a summary (e.g. "🛒 2 of 4 bought · ❌ 1 missing"), also on the "Sent to the owner" box. It updates every minute.
- **Works without internet.** If the phone loses its connection (walk-in cooler, basement), staff can keep adding items: changes are kept on the phone, even if the app is closed, and sent automatically when the connection is back. A bar says so. The app also opens offline with the last board it saw (after it was opened once online).
- **Monthly report** (admin portal → Monthly report). Pick a month: estimated spend per restaurant (from the prices you set) with the change from the month before, receipts entered, lists sent, items ordered, missing or short deliveries, spend by category for CB and KCE side by side, and the 10 most ordered items for each. **Download Excel/CSV** gives the same figures for the accountant.
- **Activity** (admin portal → Activity). Every change, with the name of the person who made it: the board (added, changed, removed, notes), sent lists (sent, edited, deleted, cleared, brought back), delivery marks, items (added, changed, removed, imported), prices, amounts paid, items marked as bought, suppliers, order day, reminders, WhatsApp number, the About page, staff accounts, and every sign-in and staff sign-up. Grouped by day; filter by person or search. Quick changes by the same person within 3 minutes show as one line. The last 10,000 entries are kept.
- **Order-day reminder** (admin portal → Order day & links). Choose how many hours before the order goes out to remind staff (needs an order day). Within that time the staff app shows a countdown on the week card. Staff who tap **🔔 Remind me** also get a phone notification once per order (on iPhone, only after adding the app to the Home Screen; the app explains how). **Send a test** sends one now.
- **Changing a sent list.** Staff can edit or delete a list for 1 hour after it was sent (`SENT_EDIT_MINUTES`); the list shows how many minutes are left, then Edit and Delete disappear and the server refuses changes. The owner can still change things in the admin portal.
- **Session timeout.** Staff are signed out after 8 hours without using the app (`SESSION_IDLE_MINUTES`) and must sign in again after 7 days even if they use it daily (`SESSION_MAX_DAYS`). A minute before, the page shows "Still there?" with an *I'm still here* button. Saving items or tapping around keeps the session alive; the board's automatic refresh does not, so a phone left open on the board still times out. Anything on the board is saved first.
- **Admin console timeout.** The owner is signed out after 2 hours without use (`ADMIN_IDLE_MINUTES`), with the same one-minute warning.
- There is a test account with username `admin` and password `admin`: see *The admin/admin test account* above.
- `REQUIRE_LOGIN=off` lets staff use the board without an account (name typed in), as before.
- `SESSION_SECRET` signs sign-in cookies; without it a random key is created and kept in `data.json`.

## How it works

**Staff**: one shared stock list (the **board**) per business. Staff open the link on any phone; no app or account is needed.
1. They type their name once, and the phone remembers it.
2. During the week, when something runs low, they tap it (**+ / −**, searchable, grouped by category). It is saved straight away on the restaurant's board, and everyone at that restaurant sees the same board, including who added each item. They can add a note per item ("Amul brand", "large size"), add something that's not on the list, or leave a note for the owner.
3. On **order day**, anyone taps **Send board to the owner**. If you set an order day and time (owner page → *Order day & links*), the board is also sent automatically then. Once sent, the board is cleared for what's needed next.
   After sending, a green **💬 Send on WhatsApp** button sends the same list on WhatsApp as well. If you save your WhatsApp number (owner page → *Order day & links*), it opens straight to your chat.
4. **Sent lists** shows every list sent for the restaurant, newest first, with the date and who sent it. Everyone at the restaurant sees the same lists, on any phone or computer. Tap a list to open it. **Edit / add more** changes it and **🗑 Delete** removes it (with Undo), until its week is over; the owner sees the change. **Add these to the board** copies an earlier order onto the board.
5. After order day, the page moves on to the board for the next order. Pages left open reload themselves when the app is updated.
6. On a computer the page has three parts: a menu with categories on the left, items in the middle, and the board on the right. On a phone, the menu opens from ☰ and the board slides up.

**Owner** (`/admin`, the owner's email and password)
- **Shopping list:** every item added up across all staff (e.g. *Onions: 7 kg, Ravi (4), Anna (3)*), sorted by category, plus notes from staff.
- Tick items off as you buy them. **Print** it, **copy** it as text, **send it on WhatsApp** to your supplier, or **download** it for Excel.
- **Who sent lists:** see who has and hasn't sent a list; delete a wrong one.
- **Manage items:** add, rename, re-categorise or remove the items staff can choose from. It comes with ~60 common restaurant items to start.
- **Prices and weekly spend:** set a price per unit on the shopping list (it's remembered for next time) or under *Manage items*. The shopping list shows the cost of each item and the estimated total, and you can enter what was actually paid from the receipts. The **Weekly spend** tab shows every week: estimated spend per restaurant, what was paid, the difference, and the average of the last 4 weeks; it can be downloaded for Excel.
- **Board status:** above the shopping list you can see whether each restaurant's board was sent, or has items not sent yet.
- **Order day & links:** set the day and time each board is sent automatically. Copy or WhatsApp the staff link to your team.
- Pick any past week to see what was ordered.

Orders are for **next week** (the week starting next Monday). Staff can tap the date to plan a later week.

## Run it

Needs [Node.js](https://nodejs.org) 18 or newer.

```bash
npm install   # only the PostgreSQL driver; not needed without DATABASE_URL
npm start
```

Then open http://localhost:3000 (staff) and http://localhost:3000/admin (owner).

| Setting      | What it does                                                  | Default  |
|--------------|---------------------------------------------------------------|----------|
| `V1_BUSINESS_ID` | Business ID allowed to bring back the version 1.0 item list | none |
| `TEST_ACCOUNT_BUSINESS_ID` | Business the admin/admin test account belongs to (off when not set); `demo` for the Demo Kitchen business, in the staff app and the admin console | none |
| `SENT_EDIT_MINUTES` | How long after sending staff can still edit or delete a list | `60` |
| `ADMIN_IDLE_MINUTES` | Sign the owner out after this many minutes without use | `120` |
| `SESSION_IDLE_MINUTES` | Sign staff out after this many minutes without use | `480` (8 h) |
| `SESSION_MAX_DAYS` | Sign staff in again after this many days regardless | `7` |
| `STAFF_CODE` | Optional code staff must enter to send a list                  | none     |
| `PORT`       | Port to listen on                                             | `3000`   |
| `DATA_DIR`   | Folder where everything is saved (`data.json`)                | `./data` |
| `DATABASE_URL` | PostgreSQL to keep everything in instead of `data.json` | none (`data.json`) |
| `PLATFORM_ADMINS` | Emails that may have a platform sign-in for `/platform` (comma-separated) | none (off) |

All data lives in one file, `data.json`: in the Railway volume when one is attached, otherwise in `data/`. **Without a volume, Railway erases it on every restart or update**; the owner page shows a red warning when that's the case. Back up that file and you've backed up everything. If the file can't be written (for example a volume that isn't writable), the owner page shows a second red warning and staff see "Not saved yet"; their changes stay on their phone and are retried.

An **About** page (ℹ️ in the staff menu) describes the app. The owner changes the text under **About** on the owner page.

## Single sign-on with Okta (optional)

With Okta turned on, staff sign in with their Okta account instead of typing their name, and you open the owner page with your Okta account instead of the owner email and password. Until the three `OKTA_` settings below are set, the app works as before.

**1. Create the app in Okta** (in your Okta Integrator org, e.g. `https://integrator-1234567.okta.com`)

1. Open the **Admin Console**, then go to **Applications → Applications → Create App Integration**.
2. Choose **OIDC - OpenID Connect** and **Web Application**, then click **Next**.
3. Fill in:
   - **App integration name:** Restaurant Supply List
   - **Grant type:** Authorization Code (already ticked)
   - **Sign-in redirect URIs:** `https://<your-app-domain>/auth/callback`
   - **Sign-out redirect URIs:** `https://<your-app-domain>/signed-out.html`
   - **Assignments:** pick who may use it (everyone, or certain groups)
4. Click **Save**. Copy the **Client ID** and **Client secret** from the app's **General** tab.
5. Your **issuer** is your Okta address, e.g. `https://integrator-1234567.okta.com` (top-right menu in the Admin Console, without `-admin`).

**2. Add these settings to the app** (on Railway: the service's **Variables** tab)

| Setting              | Value                                                                  |
|----------------------|------------------------------------------------------------------------|
| `OKTA_ISSUER`        | your Okta address, e.g. `https://integrator-1234567.okta.com`          |
| `OKTA_CLIENT_ID`     | Client ID from Okta                                                    |
| `OKTA_CLIENT_SECRET` | Client secret from Okta                                                |
| `ADMIN_EMAILS`       | Okta emails allowed on the owner page, comma-separated                 |
| `ADMIN_GROUPS`       | Okta groups allowed on the owner page, comma-separated (optional)      |
| `RESTAURANT_GROUPS`  | Okta group for each restaurant, e.g. `CB=CB Staff, KCE=KCE Staff` (optional; default: groups named `CB` and `KCE`) |
| `OKTA_PROTECT`       | `all` (default): staff and owner sign in. `admin`: only the owner page |
| `APP_URL`            | the app's public address. On Railway this is filled in automatically   |

**Restaurants from Okta groups.** Create groups named `CB` and `KCE` in Okta (Directory → Groups) and add your staff. To use other group names, set `RESTAURANT_GROUPS`, e.g. `CB=CB Staff, KCE=KCE Staff`. Okta must send the groups with the sign-in: in the app's **Sign On** tab, edit **OpenID Connect ID Token** and set **Groups claim type** to *Filter*, **Groups claim filter** to `groups` *Matches regex* `.*`. Staff who sign in without a restaurant group can't send lists. To let a group open the owner page, set `ADMIN_GROUPS`, e.g. `Owners`.

If `ADMIN_EMAILS` is empty, the owner page still asks for the owner email and password. If you use the `default` authorization server instead, set the issuer to `https://<okta-domain>/oauth2/default`.

## Putting it online so staff can reach it

Staff need to reach it from their phones, so it must run somewhere with a web address:

- **Inside the restaurant only:** run it on any always-on computer on the restaurant Wi-Fi and share `http://<that-computer's-IP>:3000`.
- **From anywhere:** deploy to a host such as Render, Railway, Fly.io or a small VPS with the included `Dockerfile`. Attach a persistent disk/volume at `/data` (or set `DATABASE_URL` to a PostgreSQL database) so lists survive restarts, and set `SESSION_SECRET` (and `STAFF_CODE` if you like) in the host's settings.

```bash
docker build -t supply-list .
docker run -d -p 3000:3000 -v supply-data:/data supply-list
```

## Tests

```bash
npm test
```

The PostgreSQL tests start a throwaway PostgreSQL server, and are skipped on a computer without PostgreSQL installed.

`test-e2e.js` is the integration test: a real browser plays an owner on a computer and a staff member on a phone, end to end. The owner registers and types in items; the staff member creates an account with the business ID, adds items and sends the list; the owner sees exactly those items, ticks a delivery and finds it all in Activity. It also checks that a removed item disappears at once and comes back if the server fails, and that no page has a script error. It's skipped where Playwright isn't installed.

`test-cluster.js` runs two copies of the server on one database, the way Railway runs replicas. It checks that someone signed in on one copy is signed in on the other, and that a change on one copy shows on the other at once. Fifty changes made on both copies at the same moment must all be kept, with nothing lost, and wrong passwords must be counted across copies. It also checks that exactly one copy runs the scheduled work, and that another takes over when it stops or crashes. Background jobs must each run exactly once, and a copy started later must have all the data.

`test-security.js` tries the common attacks on a quickly built app against a throwaway copy with two businesses: script in a name or note, another business's ID in the URL, admin APIs without signing in, secrets in the browser, signing up with an admin role, -1 or NaN quantities, guessing passwords and codes, a script uploaded as a photo, and formulas in an exported spreadsheet. Every one must be refused.

## Version 1.0 and the archived item list

Version 1.0 is saved on the `release/v1.0` branch (and as the `v1.0` tag in local copies).

After 1.0 the item list the owner uploaded (the KCE grocery list plus the extra items) was
archived for a new approach. Those items are **not deleted**: they stay in `data.json` with
`active: false` and `archived: "v1-uploaded-list"`, hidden from staff and from Manage items.
Items the owner added by hand stay as they are. To bring the list back, open
**Admin portal → Manage items → Archived: the version 1.0 item list → Bring back**
(or `POST /api/admin/items/restore-archive`).

The two restaurants (CB and KCE) were archived the same way: they moved to
`archivedRestaurants` in `data.json`, with all their boards, sent lists, spend and activity.
The app now runs as one place with no restaurant anywhere in the staff app or the Admin portal
(internally a single board with the id `board`, so the staff app is at `/board`; old `/cb` and
`/kce` links open it). Every feature works as before. Bringing CB and KCE back means moving them
from `archivedRestaurants` to `restaurants` in `data.json`; the restaurant switch and labels
come back on their own when there is more than one.

The tests run with `KEEP_V1=1`, which keeps the version 1.0 setup (CB, KCE and the item list).
