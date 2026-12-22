# PaperCraft Studio

Automated LLM question paper, step-by-step solution, and exam query studio built around two core references:

1. **IGNITE-2026 Problem Statement** — solving all four real-world exam paper limitations:
   - **01 · Prevent Repeats:** SQLite question bank tracks `used_in_papers` and runs multi-metric similarity checks (token cosine + word bigram Jaccard + character 4-gram Jaccard) before inserting new or generated questions.
   - **02 · Balanced Paper Rules:** Blueprint validator guarantees every syllabus unit appears, difficulty mix sums to `100%`, and allocated marks match target total marks exactly (with one-click **Auto-Balance**).
   - **03 · Teacher Review Gate:** Generated papers enter `Needs Review`. Teachers must verify, edit, flag, or regenerate non-duplicate replacements before finalizing as **Official Final** (which marks bank questions as `Used`).
   - **04 · Institution Templates & Export:** Live A4 preview across **College Semester**, **UPSC / State PSC Descriptive**, **SSC / Banking / RRB CBT**, and **Custom** templates with zero-dependency server downloads for **PDF (`.pdf`)** and **Microsoft Word (`.docx`)**, plus browser Print-to-PDF.

2. **Complete Guide to Indian Government Examinations by Selection Process** — full searchable directory covering **1-Tier**, **2-Tier**, and **3-Tier** exams (`UPSC CSE`, `RBI Grade B`, `SBI/IBPS PO & Clerk`, `SEBI/NABARD/PFRDA/IRDAI/SIDBI`, `LIC/NIACL/NICL/OICL/UIIC`, `APPSC Group 1/2/4`, `TGPSC`, major State PSCs, `CDS/NDA/AFCAT/CAPF/IB ACIO/PCS-J`, `SSC CGL/CHSL/JE/CPO/MTS/GD/Steno/JHT`, `RRB NTPC/ALP/JE/Group D/Technician`, `State Police/VRO`, `CTET/APTET/UGC NET/CSIR NET`), plus overlapping core sections and a context-aware **Query Bot**.

## Run Locally

```bash
pip install -r requirements.txt
uvicorn app.main:app --host 0.0.0.0 --port 8000 --reload
```

Default demo teacher accounts (password: `demo1234`):
- `ananya@papercraft.edu` (Teacher / Examination Controller)
- `vikram@papercraft.edu` (Reviewer / Subject Committee)

## Optional Live LLM Keys

The studio works immediately offline in **Demo Mode**. To enable live **Google Gemini** or **OpenAI** generation, either set `GEMINI_API_KEY` / `OPENAI_API_KEY` (see `.env.example`) or open **Demo Mode** in the top navigation bar to store a key in server memory.

## Deploy to Cloud Run Later

This repository includes a `Dockerfile` listening on `${PORT}` (`8080` default) and isolates all persistence in `app/db.py` so SQLite + local PBKDF2 sessions can be swapped cleanly to **Firestore** and **Firebase Auth** once Google Cloud is connected.
