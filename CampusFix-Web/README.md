# CampusFix — Campus Maintenance & Facilities Portal

Full-stack maintenance ticketing system built for students, staff, and campus technicians to report room issues, attach photos, track status changes, and maintain an audit trail of repair notes.

## Tech Stack

- **Backend:** FastAPI, Uvicorn, Pydantic, PyMySQL (`DictCursor`), `pwdlib[argon2]`, `python-dotenv`, `python-multipart`
- **Frontend:** React, Vite (`fetch`-based API client with Bearer token lifecycle)
- **Database:** MySQL (`campusfix_db`)

## Key Features & Security

- **Authentication:** Email registration with verification code flow, Argon2 password hashing (with legacy PBKDF2 verification fallback), and HMAC-SHA256 signed Bearer tokens.
- **Role-Based Access Control (RBAC):** Server-side enforcement across `student`, `staff`, `technician`, and `admin` roles; students/staff only read and attach files to their own requests.
- **Session Handling:** Automatic `401` detection clears stale tokens/sessions and re-opens authentication instead of leaving broken UI state.
- **Attachment & Audit Trail:** Validated image uploads (JPEG, PNG, WEBP, GIF, 5 MB cap) served from `/uploads`, plus work-log timelines per ticket.

## Project Structure

```text
CampusFix/
├── CampusFix-api/
│   ├── main.py
│   ├── requirements.txt
│   └── .env.example
├── CampusFix-Web/
│   ├── src/
│   │   ├── api.js
│   │   ├── App.jsx
│   │   └── index.css
│   └── .env.example
└── README.md
