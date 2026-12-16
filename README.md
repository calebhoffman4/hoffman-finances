# Hoffman Finances — Website Version

A plain HTML/CSS/JavaScript website (no framework, no build step) that gives
Caleb and Cara the full Hoffman Finances dashboard on their own phones, each
signed in with their own Google account.

It works by talking **directly from the browser to the "Hoffman Family
Finances" Google Sheet** using the Google Sheets API. There is no server and
there are no secrets stored anywhere:

- The only credential in the code is a Google **OAuth Client ID**, which is a
  public identifier, not a secret.
- Every read and write happens with the signed-in person's own Google access
  token.
- Google enforces access through the sheet's own sharing settings: if an
  account isn't shared on the sheet, the site simply shows "no access."

The bank connection (Plaid) and the daily totals refresh stay on Caleb's
Muse side, exactly as before. This site is just a second front door to the
same sheet — categorizations and moves made here are written into the sheet
immediately, and the morning refresh picks them up like any other edit.

## Files

| File | What it is |
|---|---|
| `index.html` | The page shell: header, sign-in / setup / access screens, tab bar, category picker. |
| `styles.css` | All styling (mobile-first, system fonts). |
| `app.js` | All logic: Google sign-in, Sheets API reads/writes, the four views. |
| `config.js` | The OAuth Client ID and the spreadsheet ID. **This is the one file you edit during setup.** |

## One-time setup

### 1. Create the Google OAuth Client ID (~10 minutes, Caleb's Google account)

1. Go to [Google Cloud Console](https://console.cloud.google.com/) and create
   a new project (name it anything, e.g. "Hoffman Finances").
2. In the project, go to **APIs & Services → Library**, search for
   **Google Sheets API**, and click **Enable**.
3. Go to **APIs & Services → OAuth consent screen**:
   - User type: **External**, then Create.
   - App name: **Hoffman Finances**. Fill in your email as the support /
     developer contact and Save.
   - (Leaving the consent screen in "Testing" mode is fine — just add both
     Caleb's and Cara's Google accounts under **Test users**. Or click
     **Publish app** so any shared account can sign in.)
4. Go to **APIs & Services → Credentials → Create Credentials → OAuth client ID**:
   - Application type: **Web application**.
   - Under **Authorized JavaScript origins**, add every address the site will
     be opened from, e.g.:
     - `https://your-site.netlify.app` (whatever your final site URL is — step 3)
     - `http://localhost:8000` (for local testing)
   - Click **Create** and copy the **Client ID** (it ends in
     `.apps.googleusercontent.com`).
5. Open `config.js` in this folder and replace
   `PASTE_GOOGLE_OAUTH_CLIENT_ID` with that Client ID. Save the file.

> The Client ID is safe to have in the code and in the deployed site — it
> identifies the app to Google, it does not grant access to anything. Access
> comes only from signing in with an account the sheet is shared with.

### 2. Share the sheet with Cara

Open the **Hoffman Family Finances** Google Sheet → **Share** → add Cara's
Google account as **Editor** (she needs edit access so her categorizations
save). Caleb's account stays the owner.

### 3. Deploy the folder (any static host)

Upload this whole folder to any static host. Easiest options:

- **Netlify Drop**: go to
  [app.netlify.com/drop](https://app.netlify.com/drop) and drag the folder
  onto the page. You get a URL like `https://something.netlify.app`.
- **Vercel**: import the folder as a project, framework preset "Other."
- **GitHub Pages**: push the folder to a repo and enable Pages.

Whatever URL you end up with, **it must be listed as an authorized
JavaScript origin** in step 1.4 — if you deploy first and get the URL after,
just go back and add it, then the sign-in will work.

### 4. Local testing

From this folder:

```bash
python3 -m http.server 8000
```

Then open <http://localhost:8000> in a browser. (`http://localhost:8000`
must be one of the authorized origins from step 1.4.)

## Using it

- Sign in with a Google account the sheet is shared with. If the account has
  no access, the site says so — share the sheet with that account and retry.
- **Dashboard** — month score, where the money went, what's coming up,
  suggestions, big purchases, over-budget categories.
- **Budget** — this month's plan with pace bars (blue mark = where spending
  "should" be by today; green = on pace, red = past pace), monthly bills as
  checkboxes, **Needs a category** (tap "Pick a category" to file a purchase —
  it saves to the sheet immediately), and **See purchases** dropdowns on every
  category with a **Move** button to re-file a purchase.
- **Cards** — every open card with balances, due dates and fees, plus the
  closed cards.
- **Report** — past months from the sheet's archive grid (the first report
  lands January 1, 2027, covering December 2026).

Totals refresh from the bank every morning via the existing Muse finance
refresh; anything categorized or moved on the site is already in the sheet,
so the two never fight.
