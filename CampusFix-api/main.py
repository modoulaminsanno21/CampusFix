import base64
import hashlib
import hmac
import json
import os
import secrets
import smtplib
import time
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from pathlib import Path
from typing import Annotated, Literal

import pymysql
from dotenv import load_dotenv
from fastapi import (
    Depends,
    FastAPI,
    File,
    Form,
    Header,
    HTTPException,
    UploadFile,
    status,
)
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from pwdlib import PasswordHash
from pydantic import BaseModel, Field
from pymysql.cursors import DictCursor

load_dotenv()

BASE_DIR = Path(__file__).resolve().parent
UPLOAD_DIR = Path(os.getenv("UPLOAD_DIR", str(BASE_DIR / "uploads"))).resolve()
UPLOAD_DIR.mkdir(parents=True, exist_ok=True)

ALLOWED_IMAGE_TYPES = {
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/gif": ".gif",
}
MAX_UPLOAD_BYTES = 5 * 1024 * 1024  # 5 MB

AUTH_SECRET = os.getenv("AUTH_SECRET", "").strip() or secrets.token_urlsafe(32)
TOKEN_TTL_SECONDS = int(os.getenv("TOKEN_TTL_SECONDS", str(60 * 60 * 24 * 7)))  # 7 days


def _parse_cors_origins() -> list[str]:
    raw = os.getenv("CORS_ORIGINS", "").strip()
    if raw:
        return [origin.strip() for origin in raw.split(",") if origin.strip()]
    return [
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        "http://localhost:3000",
        "http://127.0.0.1:3000",
    ]


app = FastAPI(title="CampusFix API")
app.mount("/uploads", StaticFiles(directory=str(UPLOAD_DIR)), name="uploads")

app.add_middleware(
    CORSMiddleware,
    allow_origins=_parse_cors_origins(),
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

RoleType = Literal["student", "staff", "technician", "admin"]


class RegisterPayload(BaseModel):
    full_name: str = Field(..., min_length=2, max_length=120)
    email: str = Field(..., min_length=5, max_length=150)
    password: str = Field(..., min_length=6, max_length=128)
    role: RoleType = "student"


class VerifyEmailPayload(BaseModel):
    email: str = Field(..., min_length=5, max_length=150)
    code: str = Field(..., min_length=4, max_length=12)


class LoginPayload(BaseModel):
    email: str = Field(..., min_length=5, max_length=150)
    password: str = Field(..., min_length=1)


class RequestCreate(BaseModel):
    user_id: int | None = Field(default=None, gt=0)
    room_id: int = Field(..., gt=0)
    title: str = Field(..., min_length=3, max_length=150)
    category: str = Field(..., min_length=2, max_length=50)
    priority: Literal["low", "medium", "high"] = "medium"
    description: str = Field(..., min_length=5)


class RequestStatusUpdate(BaseModel):
    actor_id: int | None = Field(default=None, gt=0)
    status: Literal["open", "in_progress", "resolved", "closed"]
    note: str = Field(..., min_length=1, max_length=1000)


class AssignmentCreate(BaseModel):
    technician_id: int = Field(..., gt=0)
    assigned_by_id: int | None = Field(default=None, gt=0)
    note: str | None = Field(default=None, max_length=1000)


password_hasher = PasswordHash.recommended()


def hash_password(password: str) -> str:
    return password_hasher.hash(password)


def verify_password(password: str, stored_hash: str) -> bool:
    if not stored_hash:
        return False
    if "$" in stored_hash and not stored_hash.startswith("$"):
        salt, expected_digest = stored_hash.split("$", 1)
        computed_digest = hashlib.pbkdf2_hmac(
            "sha256", password.encode("utf-8"), salt.encode("utf-8"), 120_000
        ).hex()
        return secrets.compare_digest(computed_digest, expected_digest)
    try:
        return password_hasher.verify(password, stored_hash)
    except (ValueError, TypeError):
        return False


def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(data: str) -> bytes:
    padding = "=" * (-len(data) % 4)
    return base64.urlsafe_b64decode((data + padding).encode("ascii"))


def create_access_token(user_id: int, role: str) -> str:
    payload = {
        "sub": user_id,
        "role": role,
        "exp": int(time.time()) + TOKEN_TTL_SECONDS,
    }
    encoded_payload = _b64url_encode(
        json.dumps(payload, separators=(",", ":")).encode("utf-8")
    )
    signature = hmac.new(
        AUTH_SECRET.encode("utf-8"),
        encoded_payload.encode("ascii"),
        hashlib.sha256,
    ).digest()
    return f"{encoded_payload}.{_b64url_encode(signature)}"


def decode_access_token(token: str) -> dict:
    try:
        encoded_payload, encoded_sig = token.split(".", 1)
        expected_sig = hmac.new(
            AUTH_SECRET.encode("utf-8"),
            encoded_payload.encode("ascii"),
            hashlib.sha256,
        ).digest()
        actual_sig = _b64url_decode(encoded_sig)
        if not hmac.compare_digest(expected_sig, actual_sig):
            raise ValueError("Invalid signature")
        payload = json.loads(_b64url_decode(encoded_payload).decode("utf-8"))
        if int(payload.get("exp", 0)) < int(time.time()):
            raise ValueError("Token expired")
        if not payload.get("sub"):
            raise ValueError("Missing subject")
        return payload
    except (ValueError, KeyError, TypeError, json.JSONDecodeError) as exc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or expired authentication token. Please log in again.",
        ) from exc


def get_db_connection():
    return pymysql.connect(
        host=os.getenv("DB_HOST", "127.0.0.1"),
        port=int(os.getenv("DB_PORT", "3306")),
        user=os.getenv("DB_USER", "root"),
        password=os.getenv("DB_PASSWORD", ""),
        database=os.getenv("DB_NAME", "campusfix_db"),
        cursorclass=DictCursor,
        connect_timeout=5,
    )


def get_current_user(authorization: Annotated[str | None, Header()] = None) -> dict:
    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication required. Provide a Bearer token.",
        )
    token = authorization.split(" ", 1)[1].strip()
    claims = decode_access_token(token)
    user_id = int(claims["sub"])

    conn = None
    try:
        conn = get_db_connection()
        with conn.cursor() as cursor:
            cursor.execute(
                """
                SELECT user_id, full_name, email, role, account_status, is_verified
                FROM users
                WHERE user_id = %s
                """,
                (user_id,),
            )
            user = cursor.fetchone()
    finally:
        if conn:
            conn.close()

    if not user:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="User account no longer exists.",
        )
    if user.get("account_status") and user.get("account_status") != "active":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"Account status is '{user.get('account_status')}'. Contact campus support.",
        )
    if not user.get("is_verified"):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Please verify your email address first.",
        )
    return user


CurrentUser = Annotated[dict, Depends(get_current_user)]


def require_role(role: str | None, allowed_roles: tuple[str, ...]):
    normalized = (role or "").strip().lower()
    if normalized not in allowed_roles:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"Access denied for role '{normalized or 'unknown'}'. Required: {', '.join(allowed_roles)}.",
        )


def send_verification_email(recipient_email: str, full_name: str, code: str) -> bool:
    smtp_host = os.getenv("SMTP_HOST", "").strip()
    smtp_port = int(os.getenv("SMTP_PORT", "587"))
    smtp_user = os.getenv("SMTP_USERNAME", "").strip()
    smtp_password = os.getenv("SMTP_PASSWORD", "").strip()
    smtp_sender = os.getenv("SMTP_SENDER", smtp_user).strip()
    use_tls = os.getenv("SMTP_USE_TLS", "true").strip().lower() in ("1", "true", "yes")

    if not smtp_host or not smtp_user or not smtp_password:
        print(
            f"[CampusFix Mailer] SMTP not configured. Verification code for {recipient_email}: {code}"
        )
        return False

    subject = "CampusFix — Verify Your Email Address"
    body = (
        f"Hello {full_name},\n\n"
        f"Your CampusFix verification code is: {code}\n\n"
        f"Enter this code on the Verify Email tab to activate your account.\n"
        f"If you did not request this account, you can ignore this email."
    )

    msg = MIMEMultipart()
    msg["From"] = smtp_sender
    msg["To"] = recipient_email
    msg["Subject"] = subject
    msg.attach(MIMEText(body, "plain"))

    try:
        with smtplib.SMTP(smtp_host, smtp_port, timeout=10) as server:
            if use_tls:
                server.starttls()
            server.login(smtp_user, smtp_password)
            server.sendmail(smtp_sender, [recipient_email], msg.as_string())
        return True
    except (smtplib.SMTPException, OSError) as exc:
        print(f"[CampusFix Mailer] Failed to send email to {recipient_email}: {exc}")
        return False


def _save_attachment_record(
    cursor, request_id: int, uploaded_by: int, upload_file: UploadFile
):
    content_type = (upload_file.content_type or "").strip().lower()
    ext = ALLOWED_IMAGE_TYPES.get(content_type)
    if not ext:
        raise HTTPException(
            status_code=400,
            detail="Unsupported image format. Allowed types: JPEG, PNG, WEBP, GIF.",
        )

    raw_bytes = upload_file.file.read()
    if not raw_bytes:
        raise HTTPException(status_code=400, detail="Uploaded file is empty.")
    if len(raw_bytes) > MAX_UPLOAD_BYTES:
        raise HTTPException(
            status_code=400,
            detail="Image size exceeds the 5 MB limit.",
        )

    stored_name = f"req_{request_id}_{secrets.token_hex(8)}{ext}"
    destination = (UPLOAD_DIR / stored_name).resolve()
    if UPLOAD_DIR not in destination.parents:
        raise HTTPException(status_code=400, detail="Invalid upload path.")
    destination.write_bytes(raw_bytes)

    file_url = f"/uploads/{stored_name}"
    original_name = os.path.basename(upload_file.filename or stored_name)

    cursor.execute(
        """
        INSERT INTO request_attachments
            (request_id, uploaded_by, file_name, file_url, mime_type, file_size)
        VALUES
            (%s, %s, %s, %s, %s, %s)
        """,
        (
            request_id,
            uploaded_by,
            original_name,
            file_url,
            content_type,
            len(raw_bytes),
        ),
    )
    attachment_id = cursor.lastrowid
    return {
        "attachment_id": attachment_id,
        "request_id": request_id,
        "uploaded_by": uploaded_by,
        "file_name": original_name,
        "file_url": file_url,
        "mime_type": content_type,
        "file_size": len(raw_bytes),
    }


@app.get("/")
def root():
    return {"message": "CampusFix API is running"}


@app.get("/health")
def health():
    conn = None
    try:
        conn = get_db_connection()
        with conn.cursor() as cursor:
            cursor.execute("SELECT 1")
        return {"status": "ok", "database": "reachable"}
    except pymysql.MySQLError as exc:
        raise HTTPException(status_code=503, detail="Database unreachable") from exc
    finally:
        if conn:
            conn.close()


@app.get("/db-check")
def db_check():
    conn = None
    try:
        conn = get_db_connection()
        with conn.cursor() as cursor:
            cursor.execute("SELECT DATABASE() AS current_db")
            row = cursor.fetchone()
        db_name = row["current_db"] if row else None
        return {"connected": True, "database": db_name}
    except pymysql.MySQLError as exc:
        raise HTTPException(status_code=500, detail=f"Database error: {exc}") from exc
    finally:
        if conn:
            conn.close()


@app.post("/auth/register", status_code=status.HTTP_201_CREATED)
def auth_register(payload: RegisterPayload):
    email = payload.email.strip().lower()
    if "@" not in email or "." not in email.split("@")[-1]:
        raise HTTPException(
            status_code=400, detail="Please enter a valid email address."
        )

    verification_code = f"{secrets.randbelow(900000) + 100000}"
    pw_hash = hash_password(payload.password)

    conn = None
    try:
        conn = get_db_connection()
        with conn.cursor() as cursor:
            cursor.execute("SELECT user_id FROM users WHERE email = %s", (email,))
            if cursor.fetchone():
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="An account with this email already exists. Please log in.",
                )

            cursor.execute(
                """
                INSERT INTO users
                    (full_name, email, password_hash, role, account_status, is_verified, verification_code)
                VALUES
                    (%s, %s, %s, %s, 'active', 0, %s)
                """,
                (
                    payload.full_name.strip(),
                    email,
                    pw_hash,
                    payload.role,
                    verification_code,
                ),
            )
            new_user_id = cursor.lastrowid
        conn.commit()

        email_sent = send_verification_email(
            email, payload.full_name.strip(), verification_code
        )
        expose_dev = os.getenv("EXPOSE_DEV_CODE", "false").strip().lower() in (
            "1",
            "true",
            "yes",
        )

        response_payload = {
            "message": (
                "Account registered. Check your email inbox for the 6-digit verification code."
                if email_sent
                else "Account registered. Check your server log or email inbox for your verification code."
            ),
            "requires_verification": True,
            "email_sent": email_sent,
            "user": {
                "user_id": new_user_id,
                "full_name": payload.full_name.strip(),
                "email": email,
                "role": payload.role,
                "is_verified": False,
            },
        }
        if expose_dev:
            response_payload["dev_verification_code"] = verification_code
        return response_payload

    except HTTPException:
        if conn:
            conn.rollback()
        raise
    except pymysql.MySQLError as exc:
        if conn:
            conn.rollback()
        raise HTTPException(status_code=500, detail=f"Database error: {exc}") from exc
    finally:
        if conn:
            conn.close()


@app.post("/auth/verify-email")
def auth_verify_email(payload: VerifyEmailPayload):
    email = payload.email.strip().lower()
    conn = None
    try:
        conn = get_db_connection()
        with conn.cursor() as cursor:
            cursor.execute(
                """
                SELECT user_id, full_name, email, role, is_verified, verification_code
                FROM users
                WHERE email = %s
                """,
                (email,),
            )
            user = cursor.fetchone()
            if not user:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail="No account found with that email.",
                )

            if user.get("is_verified"):
                return {
                    "message": "Email is already verified. You can log in now.",
                    "user": {
                        "user_id": user["user_id"],
                        "full_name": user["full_name"],
                        "email": user["email"],
                        "role": user["role"],
                        "is_verified": True,
                    },
                }

            if str(user.get("verification_code") or "").strip() != payload.code.strip():
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Invalid verification code.",
                )

            cursor.execute(
                "UPDATE users SET is_verified = 1, verification_code = NULL WHERE user_id = %s",
                (user["user_id"],),
            )
        conn.commit()

        return {
            "message": "Email verified! You can now log in.",
            "user": {
                "user_id": user["user_id"],
                "full_name": user["full_name"],
                "email": user["email"],
                "role": user["role"],
                "is_verified": True,
            },
        }
    except HTTPException:
        if conn:
            conn.rollback()
        raise
    except pymysql.MySQLError as exc:
        if conn:
            conn.rollback()
        raise HTTPException(status_code=500, detail=f"Database error: {exc}") from exc
    finally:
        if conn:
            conn.close()


@app.post("/auth/login")
def auth_login(payload: LoginPayload):
    email = payload.email.strip().lower()
    conn = None
    try:
        conn = get_db_connection()
        with conn.cursor() as cursor:
            cursor.execute(
                """
                SELECT user_id, full_name, email, password_hash, role, account_status, is_verified
                FROM users
                WHERE email = %s
                """,
                (email,),
            )
            user = cursor.fetchone()
            if not user or not verify_password(
                payload.password, user.get("password_hash") or ""
            ):
                raise HTTPException(
                    status_code=status.HTTP_401_UNAUTHORIZED,
                    detail="Invalid email or password. Register first if you do not have an account.",
                )

            if user.get("account_status") and user.get("account_status") != "active":
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail=f"Account status is '{user.get('account_status')}'. Contact campus support.",
                )

            if not user.get("is_verified"):
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail="Please verify your email code before logging in.",
                )

            token = create_access_token(int(user["user_id"]), str(user["role"]))
            return {
                "message": "Logged in successfully.",
                "token": token,
                "token_type": "bearer",
                "user": {
                    "user_id": user["user_id"],
                    "full_name": user["full_name"],
                    "email": user["email"],
                    "role": user["role"],
                    "is_verified": True,
                },
            }
    except HTTPException:
        raise
    except pymysql.MySQLError as exc:
        raise HTTPException(status_code=500, detail=f"Database error: {exc}") from exc
    finally:
        if conn:
            conn.close()


@app.get("/auth/me")
def auth_me(current_user: CurrentUser):
    return {"user": current_user}


@app.get("/rooms")
def list_rooms():
    conn = None
    try:
        conn = get_db_connection()
        with conn.cursor() as cursor:
            cursor.execute(
                """
                SELECT room_id, room_code, building_name, floor_number, capacity
                FROM rooms
                ORDER BY room_id ASC
                """
            )
            rooms = cursor.fetchall()
        return rooms
    except pymysql.MySQLError as exc:
        raise HTTPException(status_code=500, detail=f"Database error: {exc}") from exc
    finally:
        if conn:
            conn.close()


@app.get("/rooms/{room_code}")
def get_room(room_code: str):
    conn = None
    try:
        conn = get_db_connection()
        with conn.cursor() as cursor:
            cursor.execute(
                """
                SELECT room_id, room_code, building_name, floor_number, capacity
                FROM rooms
                WHERE UPPER(room_code) = UPPER(%s)
                """,
                (room_code,),
            )
            room = cursor.fetchone()
        if not room:
            raise HTTPException(status_code=404, detail=f"Room '{room_code}' not found")
        return room
    except HTTPException:
        raise
    except pymysql.MySQLError as exc:
        raise HTTPException(status_code=500, detail=f"Database error: {exc}") from exc
    finally:
        if conn:
            conn.close()


@app.get("/technicians")
def list_technicians(current_user: CurrentUser):
    require_role(current_user.get("role"), ("technician", "admin"))
    conn = None
    try:
        conn = get_db_connection()
        with conn.cursor() as cursor:
            cursor.execute(
                """
                SELECT user_id, full_name, email
                FROM users
                WHERE role = 'technician' AND account_status = 'active'
                ORDER BY full_name ASC
                """
            )
            techs = cursor.fetchall()
        return {"technicians": techs}
    except pymysql.MySQLError as exc:
        raise HTTPException(status_code=500, detail=f"Database error: {exc}") from exc
    finally:
        if conn:
            conn.close()


@app.get("/requests")
def list_requests(
    current_user: CurrentUser,
    request_status: Literal["open", "in_progress", "resolved", "closed"] | None = None,
    priority: Literal["low", "medium", "high"] | None = None,
    room_code: str | None = None,
    user_id: int | None = None,
):
    conn = None
    try:
        query = """
            SELECT
                mr.request_id,
                mr.user_id,
                mr.title,
                mr.category,
                mr.priority,
                mr.description,
                mr.status,
                mr.created_at,
                r.room_code,
                r.building_name,
                u.full_name AS reported_by,
                (
                    SELECT wl.note
                    FROM work_logs wl
                    WHERE wl.request_id = mr.request_id
                    ORDER BY wl.log_id DESC
                    LIMIT 1
                ) AS latest_feedback
            FROM maintenance_requests mr
            JOIN rooms r ON mr.room_id = r.room_id
            JOIN users u ON mr.user_id = u.user_id
            WHERE 1=1
        """
        params: list[object] = []

        role = (current_user.get("role") or "").strip().lower()
        current_user_id = int(current_user["user_id"])

        if role in ("student", "staff"):
            query += " AND mr.user_id = %s"
            params.append(current_user_id)
        elif user_id is not None and user_id > 0:
            query += " AND mr.user_id = %s"
            params.append(user_id)

        if request_status is not None:
            query += " AND mr.status = %s"
            params.append(request_status)

        if priority is not None:
            query += " AND mr.priority = %s"
            params.append(priority)

        if room_code is not None and room_code.strip():
            query += " AND UPPER(r.room_code) = UPPER(%s)"
            params.append(room_code.strip())

        query += " ORDER BY mr.request_id DESC"

        conn = get_db_connection()
        with conn.cursor() as cursor:
            cursor.execute(query, tuple(params))
            requests_data = cursor.fetchall()

            request_ids = [row["request_id"] for row in requests_data]
            attachments_map: dict[int, list[dict]] = {rid: [] for rid in request_ids}

            if request_ids:
                placeholders = ", ".join(["%s"] * len(request_ids))
                cursor.execute(
                    f"""
                    SELECT attachment_id, request_id, uploaded_by, file_name, file_url, mime_type, file_size, created_at
                    FROM request_attachments
                    WHERE request_id IN ({placeholders})
                    ORDER BY attachment_id ASC
                    """,
                    tuple(request_ids),
                )
                for att in cursor.fetchall():
                    attachments_map.setdefault(att["request_id"], []).append(att)

            for row in requests_data:
                row["attachments"] = attachments_map.get(row["request_id"], [])

        return requests_data
    except pymysql.MySQLError as exc:
        raise HTTPException(status_code=500, detail=f"Database error: {exc}") from exc
    finally:
        if conn:
            conn.close()


@app.post("/requests", status_code=status.HTTP_201_CREATED)
def create_request(payload: RequestCreate, current_user: CurrentUser):
    require_role(current_user.get("role"), ("student", "staff", "admin"))
    creator_id = int(current_user["user_id"])

    conn = None
    try:
        conn = get_db_connection()
        with conn.cursor() as cursor:
            cursor.execute(
                "SELECT room_id FROM rooms WHERE room_id = %s", (payload.room_id,)
            )
            if not cursor.fetchone():
                raise HTTPException(
                    status_code=404, detail=f"Room with id {payload.room_id} not found"
                )

            cursor.execute(
                """
                INSERT INTO maintenance_requests
                    (user_id, room_id, title, category, priority, description, status)
                VALUES
                    (%s, %s, %s, %s, %s, %s, 'open')
                """,
                (
                    creator_id,
                    payload.room_id,
                    payload.title.strip(),
                    payload.category.strip().lower(),
                    payload.priority,
                    payload.description.strip(),
                ),
            )
            new_request_id = cursor.lastrowid

            cursor.execute(
                """
                SELECT
                    mr.request_id,
                    mr.user_id,
                    mr.title,
                    mr.category,
                    mr.priority,
                    mr.description,
                    mr.status,
                    mr.created_at,
                    r.room_code,
                    r.building_name,
                    u.full_name AS reported_by
                FROM maintenance_requests mr
                JOIN rooms r ON mr.room_id = r.room_id
                JOIN users u ON mr.user_id = u.user_id
                WHERE mr.request_id = %s
                """,
                (new_request_id,),
            )
            created_request = cursor.fetchone()
            if not created_request:
                raise HTTPException(
                    status_code=500, detail="Failed to load created request."
                )
            created_request["attachments"] = []
        conn.commit()
        return created_request
    except HTTPException:
        if conn:
            conn.rollback()
        raise
    except pymysql.MySQLError as exc:
        if conn:
            conn.rollback()
        raise HTTPException(status_code=500, detail=f"Database error: {exc}") from exc
    finally:
        if conn:
            conn.close()


@app.post("/requests/{request_id}/attachments", status_code=status.HTTP_201_CREATED)
def upload_request_attachment(
    request_id: int,
    current_user: CurrentUser,
    file: Annotated[UploadFile, File(...)],
    uploaded_by: Annotated[int | None, Form()] = None,
):
    if request_id <= 0:
        raise HTTPException(
            status_code=400,
            detail="request_id must be a positive integer",
        )

    role = (current_user.get("role") or "").strip().lower()
    uploader_id = int(current_user["user_id"])

    conn = None
    try:
        conn = get_db_connection()
        with conn.cursor() as cursor:
            cursor.execute(
                "SELECT request_id, user_id FROM maintenance_requests WHERE request_id = %s",
                (request_id,),
            )
            req_row = cursor.fetchone()
            if not req_row:
                raise HTTPException(
                    status_code=404, detail=f"Request {request_id} not found"
                )
            if role in ("student", "staff") and int(req_row["user_id"]) != uploader_id:
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail="You can only attach files to your own maintenance requests.",
                )

            saved = _save_attachment_record(cursor, request_id, uploader_id, file)
        conn.commit()
        return saved
    except HTTPException:
        if conn:
            conn.rollback()
        raise
    except pymysql.MySQLError as exc:
        if conn:
            conn.rollback()
        raise HTTPException(status_code=500, detail=f"Database error: {exc}") from exc
    finally:
        if conn:
            conn.close()


@app.patch("/requests/{request_id}/status")
def update_request_status(
    request_id: int,
    payload: RequestStatusUpdate,
    current_user: CurrentUser,
):
    if request_id <= 0:
        raise HTTPException(
            status_code=400, detail="request_id must be a positive integer"
        )
    require_role(current_user.get("role"), ("technician", "admin"))
    actor_id = int(current_user["user_id"])

    conn = None
    try:
        conn = get_db_connection()
        with conn.cursor() as cursor:
            cursor.execute(
                "SELECT request_id FROM maintenance_requests WHERE request_id = %s",
                (request_id,),
            )
            if not cursor.fetchone():
                raise HTTPException(
                    status_code=404, detail=f"Request {request_id} not found"
                )

            cursor.execute(
                "UPDATE maintenance_requests SET status = %s WHERE request_id = %s",
                (payload.status, request_id),
            )

            cursor.execute(
                """
                INSERT INTO work_logs (request_id, actor_id, note, status_after)
                VALUES (%s, %s, %s, %s)
                """,
                (request_id, actor_id, payload.note.strip(), payload.status),
            )

            cursor.execute(
                """
                SELECT
                    mr.request_id,
                    mr.user_id,
                    mr.title,
                    mr.category,
                    mr.priority,
                    mr.description,
                    mr.status,
                    mr.created_at,
                    r.room_code,
                    r.building_name,
                    u.full_name AS reported_by
                FROM maintenance_requests mr
                JOIN rooms r ON mr.room_id = r.room_id
                JOIN users u ON mr.user_id = u.user_id
                WHERE mr.request_id = %s
                """,
                (request_id,),
            )
            updated_request = cursor.fetchone()
            if not updated_request:
                raise HTTPException(
                    status_code=500, detail="Failed to load updated request."
                )
        conn.commit()
        return updated_request
    except HTTPException:
        if conn:
            conn.rollback()
        raise
    except pymysql.MySQLError as exc:
        if conn:
            conn.rollback()
        raise HTTPException(status_code=500, detail=f"Database error: {exc}") from exc
    finally:
        if conn:
            conn.close()


@app.get("/requests/{request_id}/logs")
def get_request_logs(request_id: int, current_user: CurrentUser):
    if request_id <= 0:
        raise HTTPException(
            status_code=400, detail="request_id must be a positive integer"
        )

    role = (current_user.get("role") or "").strip().lower()
    user_id = int(current_user["user_id"])

    conn = None
    try:
        conn = get_db_connection()
        with conn.cursor() as cursor:
            cursor.execute(
                "SELECT request_id, user_id FROM maintenance_requests WHERE request_id = %s",
                (request_id,),
            )
            req_row = cursor.fetchone()
            if not req_row:
                raise HTTPException(
                    status_code=404, detail=f"Request {request_id} not found"
                )
            if role in ("student", "staff") and int(req_row["user_id"]) != user_id:
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail="Access denied to work logs for this request.",
                )

            cursor.execute(
                """
                SELECT
                    wl.log_id,
                    wl.request_id,
                    wl.actor_id,
                    u.full_name AS actor_name,
                    u.role AS actor_role,
                    wl.note,
                    wl.status_after,
                    wl.created_at
                FROM work_logs wl
                LEFT JOIN users u ON wl.actor_id = u.user_id
                WHERE wl.request_id = %s
                ORDER BY wl.log_id DESC
                """,
                (request_id,),
            )
            logs = cursor.fetchall()
        return {"request_id": request_id, "logs": logs}
    except HTTPException:
        raise
    except pymysql.MySQLError as exc:
        raise HTTPException(status_code=500, detail=f"Database error: {exc}") from exc
    finally:
        if conn:
            conn.close()


@app.post("/requests/{request_id}/assignments", status_code=status.HTTP_201_CREATED)
def assign_technician(
    request_id: int,
    payload: AssignmentCreate,
    current_user: CurrentUser,
):
    if request_id <= 0:
        raise HTTPException(
            status_code=400, detail="request_id must be a positive integer"
        )
    require_role(current_user.get("role"), ("technician", "admin"))
    assigner_id = int(current_user["user_id"])

    conn = None
    try:
        conn = get_db_connection()
        with conn.cursor() as cursor:
            cursor.execute(
                "SELECT request_id, status FROM maintenance_requests WHERE request_id = %s",
                (request_id,),
            )
            req_row = cursor.fetchone()
            if not req_row:
                raise HTTPException(
                    status_code=404, detail=f"Request {request_id} not found"
                )

            cursor.execute(
                "SELECT user_id, full_name FROM users WHERE user_id = %s AND role = 'technician'",
                (payload.technician_id,),
            )
            tech_row = cursor.fetchone()
            if not tech_row:
                raise HTTPException(
                    status_code=404,
                    detail=f"Technician with id {payload.technician_id} not found",
                )

            cursor.execute(
                """
                INSERT INTO request_assignments (request_id, technician_id)
                VALUES (%s, %s)
                """,
                (request_id, payload.technician_id),
            )
            assignment_id = cursor.lastrowid

            log_note = (
                payload.note.strip()
                if payload.note and payload.note.strip()
                else f"Assigned technician {tech_row['full_name']} (ID {payload.technician_id})"
            )
            cursor.execute(
                """
                INSERT INTO work_logs (request_id, actor_id, note, status_after)
                VALUES (%s, %s, %s, %s)
                """,
                (request_id, assigner_id, log_note, req_row["status"]),
            )
        conn.commit()
        return {
            "assignment_id": assignment_id,
            "request_id": request_id,
            "technician_id": payload.technician_id,
            "technician_name": tech_row["full_name"],
            "assigned_by": assigner_id,
            "status_after": req_row["status"],
        }
    except HTTPException:
        if conn:
            conn.rollback()
        raise
    except pymysql.MySQLError as exc:
        if conn:
            conn.rollback()
        raise HTTPException(status_code=500, detail=f"Database error: {exc}") from exc
    finally:
        if conn:
            conn.close()
