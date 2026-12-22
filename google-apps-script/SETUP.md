# Connecting PaperCraft Studio to Google Apps Script

This bridge lets PaperCraft Studio connect directly to **Google Sheets**, **Google Docs**, and **Gmail** using a single Apps Script Web App URL — no Google Cloud OAuth project required.

## 5-Minute Setup

1. **Open a Google Sheet** (create a blank one named `PaperCraft Studio — Sync Hub`).
2. Click **Extensions → Apps Script**.
3. Delete any sample code in `Code.gs` and paste the contents of `google-apps-script/Code.gs` (or use **Copy `Code.gs`** inside PaperCraft Studio → **Settings → Google Apps Script**).
4. *(Recommended)* Add a shared secret token:
   - Open **Project Settings → Script Properties → Add script property**
   - Property: `PAPERCRAFT_TOKEN`
   - Value: any strong random string (paste the exact same value inside PaperCraft Studio Settings).
5. Run **`setupPaperCraft`** once from the editor toolbar to approve Sheets, Docs, and Gmail permissions and create the four tabs: `Attempts`, `QuestionBank`, `Papers`, and `EmailLog`.
6. Click **Deploy → New deployment**:
   - Type: **Web app**
   - Execute as: **Me**
   - Who has access: **Anyone** *(keep the URL private and set `PAPERCRAFT_TOKEN` above for security)*
7. Copy the deployed **Web app URL** (ends with `/exec`).
8. In **PaperCraft Studio**, open the top-right profile menu → **Google Apps Script** (or the Settings button), paste the URL (and optional token), click **Save Settings**, then **Test Connection**.

## What Syncs
- **Attempts → Google Sheet (`Attempts`):** Log any exam attempt manually or turn on **Auto-log attempts**.
- **Question Papers → Google Docs:** Export directly from **Export Studio** using the selected template and packet mode (`Student Copy`, `Solutions`, or `Combined`) with full Part A/B/C unit sections, tables, and marking rubric. Every export is indexed in the `Papers` tab.
- **Gmail Notifications:** Send score reports or paper summaries (no answer keys leaked for Student Copy!) from Export Studio or automatically when finalizing a paper.
- **Two-Way Question Bank Sync (`QuestionBank`):** Use **Push to Sheet** and **Pull from Sheet** in the Question Bank tab to upsert or import questions safely with duplicate protection.
