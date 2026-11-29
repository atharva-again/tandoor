#!/usr/bin/env python3
"""Internal Shruti inference service with authenticated durable job handling."""

import hashlib
import json
import os
import sqlite3
import subprocess
import tempfile
import threading
import time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlparse

from cactus import Whistle

MODEL_PATH = os.environ.get("SHRUTI_MODEL_PATH", "/opt/models/shruti.cact")
IDENTITY_DIR = Path(os.environ.get("TANDOOR_STT_IDENTITY_DIR", "/tandoor/identities"))
MAX_AUDIO_BYTES = 20 * 1024 * 1024
MAX_OUTSTANDING_PER_WORKER = 2
MAX_GLOBAL_WAITING = 64
MAX_HTTP_HANDLERS = 80
JOB_EXECUTION_TIMEOUT_SECONDS = 2 * 60
MODEL_SHA256 = "b189e954aaed4a9fd41acbad3ac05e486381e96325b22a4c695b9ea5153d7065"
DATABASE_PATH = os.environ.get("TANDOOR_STT_DATABASE", "/tandoor/stt-data/jobs.sqlite3")


def validate_model() -> None:
    digest = hashlib.sha256()
    with open(MODEL_PATH, "rb") as model_file:
        for block in iter(lambda: model_file.read(1024 * 1024), b""):
            digest.update(block)
    if digest.hexdigest() != MODEL_SHA256:
        raise RuntimeError("Pinned Shruti model checksum did not match.")


def load_worker_identities() -> dict[str, str]:
    """Map one-way token fingerprints to opaque scheduler keys."""
    identities: dict[str, str] = {}
    try:
        records = IDENTITY_DIR.glob("*.json")
        for path in records:
            try:
                record = json.loads(path.read_text())
            except (OSError, json.JSONDecodeError):
                continue
            if not isinstance(record, dict):
                continue
            token_hash = record.get("tokenHash")
            worker_key = record.get("workerKey")
            if (
                isinstance(token_hash, str)
                and len(token_hash) == 64
                and isinstance(worker_key, str)
                and worker_key
            ):
                identities[token_hash] = worker_key
    except OSError:
        pass
    return identities


@contextmanager
def database():
    connection = sqlite3.connect(DATABASE_PATH, timeout=30)
    try:
        connection.execute("PRAGMA synchronous=FULL")
        yield connection
        connection.commit()
    except BaseException:
        connection.rollback()
        raise
    finally:
        connection.close()


def initialize_database() -> None:
    Path(DATABASE_PATH).parent.mkdir(parents=True, exist_ok=True)
    with database() as connection:
        connection.execute("PRAGMA journal_mode=WAL")
        connection.execute(
            """CREATE TABLE IF NOT EXISTS jobs (
                job_id TEXT PRIMARY KEY,
                worker_key TEXT NOT NULL,
                audio_sha256 TEXT,
                audio BLOB,
                state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'done', 'failed')),
                text TEXT,
                error TEXT,
                error_kind TEXT,
                created_at REAL NOT NULL,
                updated_at REAL NOT NULL
            )"""
        )
        columns = {row[1] for row in connection.execute("PRAGMA table_info(jobs)")}
        if "audio_sha256" not in columns:
            connection.execute("ALTER TABLE jobs ADD COLUMN audio_sha256 TEXT")
        if "error_kind" not in columns:
            connection.execute("ALTER TABLE jobs ADD COLUMN error_kind TEXT")
        connection.execute("CREATE INDEX IF NOT EXISTS jobs_queue ON jobs(state, created_at)")
        # A process may have stopped while inference was running. Keep the
        # accepted request and retry it after the model is ready again.
        connection.execute(
            "UPDATE jobs SET state='queued', updated_at=? WHERE state='running'",
            (time.time(),),
        )
        connection.execute(
            "DELETE FROM jobs WHERE state IN ('done', 'failed') AND updated_at < ?",
            (time.time() - 30 * 24 * 60 * 60,),
        )


class Job:
    def __init__(self, job_id: str, worker_key: str, audio: bytes):
        self.job_id = job_id
        self.worker_key = worker_key
        self.audio = audio


class DurableScheduler:
    """One model slot backed by a persistent FIFO queue."""

    def __init__(self):
        self.model: Whistle | None = None
        self.model_error: Exception | None = None
        self.condition = threading.Condition()
        self.closed = False
        self.dispatcher = threading.Thread(target=self._dispatch, daemon=True)
        self.watchdog = threading.Thread(target=self._watch_running_job, daemon=True)
        self.dispatcher.start()
        self.watchdog.start()

    def _watch_running_job(self) -> None:
        while not self.closed:
            time.sleep(1)
            with database() as connection:
                row = connection.execute(
                    "SELECT job_id, updated_at FROM jobs WHERE state='running' ORDER BY updated_at LIMIT 1"
                ).fetchone()
            if row and time.time() - row[1] >= JOB_EXECUTION_TIMEOUT_SECONDS:
                with database() as connection:
                    expired = connection.execute(
                        "UPDATE jobs SET state='failed', error=?, error_kind='timeout', audio=NULL, updated_at=? "
                        "WHERE job_id=? AND state='running'",
                        ("Transcription took too long.", time.time(), row[0]),
                    ).rowcount
                if expired:
                    print("A Shruti job exceeded its execution limit; restarting the service.", flush=True)
                    # The native inference call cannot be safely interrupted as a
                    # Python thread. Let the container restart the process and
                    # recover the queued jobs from SQLite.
                    os._exit(1)

    @property
    def ready(self) -> bool:
        with self.condition:
            return self.model is not None and self.dispatcher.is_alive()

    def set_model(self, model: Whistle) -> None:
        with self.condition:
            self.model = model
            self.condition.notify_all()

    def set_model_error(self, error: Exception) -> None:
        with self.condition:
            self.model_error = error
            self.condition.notify_all()

    def enqueue(self, job_id: str, worker_key: str, audio: bytes) -> None:
        now = time.time()
        audio_hash = hashlib.sha256(audio).hexdigest()
        with self.condition, database() as connection:
            if self.closed:
                raise RuntimeError("STT service is shutting down.")
            if self.model_error is not None:
                raise RuntimeError("The Shruti model could not be initialized.")
            connection.execute("BEGIN IMMEDIATE")
            existing = connection.execute(
                "SELECT worker_key, state, text, error, error_kind, audio_sha256 FROM jobs WHERE job_id=?",
                (job_id,),
            ).fetchone()
            if existing is None:
                worker_count = connection.execute(
                    "SELECT COUNT(*) FROM jobs WHERE worker_key=? AND state IN ('queued', 'running')",
                    (worker_key,),
                ).fetchone()[0]
                global_count = connection.execute(
                    "SELECT COUNT(*) FROM jobs WHERE state IN ('queued', 'running')"
                ).fetchone()[0]
                if worker_count >= MAX_OUTSTANDING_PER_WORKER or global_count >= MAX_GLOBAL_WAITING:
                    raise OverflowError("STT is busy; please retry shortly.")
                connection.execute(
                    "INSERT INTO jobs(job_id, worker_key, audio_sha256, audio, state, created_at, updated_at) VALUES (?, ?, ?, ?, 'queued', ?, ?)",
                    (job_id, worker_key, audio_hash, audio, now, now),
                )
                self.condition.notify()
            elif existing[0] != worker_key:
                raise PermissionError("This transcription request ID belongs to another worker.")
            elif existing[5] is not None and existing[5] != audio_hash:
                raise ValueError("The same transcription request ID was used for different audio.")
            elif existing[1] == "failed" and existing[4] == "unavailable":
                worker_count = connection.execute(
                    "SELECT COUNT(*) FROM jobs WHERE worker_key=? AND state IN ('queued', 'running')",
                    (worker_key,),
                ).fetchone()[0]
                global_count = connection.execute(
                    "SELECT COUNT(*) FROM jobs WHERE state IN ('queued', 'running')"
                ).fetchone()[0]
                if worker_count >= MAX_OUTSTANDING_PER_WORKER or global_count >= MAX_GLOBAL_WAITING:
                    raise OverflowError("STT is busy; please retry shortly.")
                connection.execute(
                    "UPDATE jobs SET state='queued', audio=?, text=NULL, error=NULL, error_kind=NULL, updated_at=? "
                    "WHERE job_id=? AND state='failed'",
                    (audio, now, job_id),
                )
                self.condition.notify()

    def status(self, job_id: str, worker_key: str) -> tuple[str, str | None, str | None, str | None]:
        with database() as connection:
            row = connection.execute(
                "SELECT state, text, error, error_kind FROM jobs WHERE job_id=? AND worker_key=?",
                (job_id, worker_key),
            ).fetchone()
        if row is None:
            raise KeyError("The transcription job was not found.")
        return row[0], row[1], row[2], row[3]

    def _dispatch(self) -> None:
        while True:
            with self.condition:
                while not self.closed:
                    if self.model is None or self.model_error is not None:
                        self.condition.wait(timeout=1)
                        continue
                    with database() as connection:
                        row = connection.execute(
                            "SELECT job_id, worker_key, audio FROM jobs WHERE state='queued' ORDER BY created_at, job_id LIMIT 1"
                        ).fetchone()
                        if row:
                            job_id, worker_key, audio = row
                            changed = connection.execute(
                                "UPDATE jobs SET state='running', updated_at=? WHERE job_id=? AND state='queued'",
                                (time.time(), job_id),
                            ).rowcount
                            if changed:
                                job = Job(job_id, worker_key, audio)
                                break
                    self.condition.wait(timeout=1)
                if self.closed:
                    return
            error_kind = None
            try:
                with tempfile.TemporaryDirectory(prefix="tandoor-stt-") as directory:
                    source = os.path.join(directory, "voice.oga")
                    wav = os.path.join(directory, "voice.wav")
                    with open(source, "wb") as audio_file:
                        audio_file.write(job.audio)
                    subprocess.run(
                        ["ffmpeg", "-nostdin", "-v", "error", "-y", "-i", source,
                         "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wav],
                        check=True, timeout=120, capture_output=True,
                    )
                    model = self.model
                    if model is None:
                        raise RuntimeError("The Shruti model is not ready.")
                    result = model.transcribe(wav)
                    text = result.get("text", "").strip() if isinstance(result, dict) else ""
                    error_text = None
            except (subprocess.CalledProcessError, subprocess.TimeoutExpired, OSError) as error:
                text = None
                error_kind = "invalid_audio"
                error_text = str(error)[:500] or "The audio could not be decoded."
            except Exception as error:
                text = None
                error_kind = "unavailable"
                error_text = str(error)[:500] or "Shruti could not transcribe the voice note."
            with self.condition:
                with database() as connection:
                    connection.execute(
                        "UPDATE jobs SET state=?, text=?, error=?, error_kind=?, audio=NULL, updated_at=? WHERE job_id=?",
                        ("failed" if error_text else "done", text, error_text, error_kind, time.time(), job.job_id),
                    )
                self.condition.notify_all()


def _load_model() -> Whistle:
    validate_model()
    return Whistle(MODEL_PATH)


initialize_database()
SCHEDULER = DurableScheduler()


class BoundedThreadingHTTPServer(ThreadingHTTPServer):
    request_queue_size = 64
    daemon_threads = True

    def __init__(self, address, handler):
        self.handler_slots = threading.BoundedSemaphore(MAX_HTTP_HANDLERS)
        super().__init__(address, handler)

    def process_request(self, request, client_address):
        if not self.handler_slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except Exception:
            self.handler_slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.handler_slots.release()


class Handler(BaseHTTPRequestHandler):
    server_version = "TandoorSTT/1"

    def do_GET(self) -> None:
        path = urlparse(self.path).path
        if path == "/health":
            self._json(200, {"ready": SCHEDULER.ready, "failed": SCHEDULER.model_error is not None})
            return
        job_id = self._job_id(path)
        if job_id is None:
            self.send_error(404)
            return
        worker_key = self._worker_key()
        if worker_key is None:
            self.send_error(401)
            return
        try:
            state, text, error, error_kind = SCHEDULER.status(job_id, worker_key)
        except KeyError:
            self.send_error(404)
            return
        value: dict = {"state": state}
        if state == "done":
            value["text"] = text or ""
        elif state == "failed":
            value["error"] = error or "Shruti could not transcribe the voice note."
            value["retryable"] = error_kind == "unavailable"
        self._json(200, value)

    def do_PUT(self) -> None:
        job_id = self._job_id(urlparse(self.path).path)
        if job_id is None:
            self.send_error(404)
            return
        worker_key = self._worker_key()
        if worker_key is None:
            self.send_error(401)
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self.send_error(400)
            return
        if length <= 0 or length > MAX_AUDIO_BYTES:
            self.send_error(413)
            return
        audio = self.rfile.read(length)
        if len(audio) != length:
            self.send_error(400)
            return
        try:
            SCHEDULER.enqueue(job_id, worker_key, audio)
            self._json(202, {"accepted": True})
        except OverflowError as error:
            self._json(429, {"error": str(error)})
        except ValueError as error:
            self._json(422, {"error": str(error)})
        except PermissionError as error:
            self._json(403, {"error": str(error)})
        except RuntimeError as error:
            self._json(503, {"error": str(error)[:500]})
        except Exception as error:
            self._json(500, {"error": str(error)[:500]})

    def _worker_key(self) -> str | None:
        token = self.headers.get("Authorization", "")
        if token.startswith("Bearer "):
            token = token[7:]
        token_hash = hashlib.sha256(token.encode()).hexdigest()
        return load_worker_identities().get(token_hash)

    @staticmethod
    def _job_id(path: str) -> str | None:
        prefix = "/v1/jobs/"
        if not path.startswith(prefix):
            return None
        job_id = unquote(path[len(prefix):])
        return job_id if job_id and len(job_id) <= 256 and "/" not in job_id else None

    def _json(self, status: int, value: dict) -> None:
        body = json.dumps(value, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt: str, *args) -> None:
        # Do not log request bodies, transcripts, or credentials.
        if self.path == "/health":
            return
        super().log_message(fmt, *args)


if __name__ == "__main__":
    server = BoundedThreadingHTTPServer(
        ("0.0.0.0", int(os.environ.get("TANDOOR_STT_PORT", "8000"))),
        Handler,
    )
    def load_model() -> None:
        try:
            SCHEDULER.set_model(_load_model())
        except Exception as error:
            SCHEDULER.set_model_error(error)
            print(f"Could not initialize Shruti: {error}", flush=True)

    threading.Thread(target=load_model, name="shruti-model-loader", daemon=True).start()
    serving = threading.Thread(target=server.serve_forever, name="stt-http-server", daemon=True)
    serving.start()
    try:
        while serving.is_alive():
            SCHEDULER.dispatcher.join(timeout=1)
            if not SCHEDULER.dispatcher.is_alive():
                raise RuntimeError("The STT job dispatcher stopped; exiting so Podman can restart the service.")
    finally:
        server.shutdown()
        server.server_close()
