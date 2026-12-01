"""SQLite-backed queue and scheduler for independently deployed voice models."""

import hashlib
import os
import sqlite3
import threading
import time
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Iterator

RETENTION_BATCH = 64
MAINTENANCE_INTERVAL = 60
InferenceResult = str | bytes


@dataclass(frozen=True)
class Submission:
    payload: bytes
    expires_at: float  # Zero means the client supplied no deadline.


Inference = Callable[[Submission], InferenceResult]


@dataclass(frozen=True)
class JobConfig:
    name: str
    model: str
    database: Path
    max_pending: int
    execution_timeout: int
    retention_days: int
    replay_inference: bool = True


class InvalidJobInput(ValueError):
    """Inference cannot succeed with this input; don't enqueue it again."""


class InvalidJobOutput(TypeError):
    """The model adapter violated its output contract; a retry would not fix it."""


class ModelInitializationFailed(RuntimeError):
    """The service cannot process jobs until its model is fixed and restarted."""


@dataclass(frozen=True)
class JobStatus:
    state: str
    error: str | None
    error_kind: str | None


class JobStore:
    def __init__(self, config: JobConfig):
        self.config = config
        self.timeout_error = f"{config.name} inference took too long."
        self._initialize()

    @contextmanager
    def connect(self) -> Iterator[sqlite3.Connection]:
        connection = sqlite3.connect(self.config.database, timeout=30)
        try:
            connection.execute("PRAGMA synchronous=FULL")
            with connection:
                yield connection
        finally:
            connection.close()

    def _initialize(self) -> None:
        self.config.database.parent.mkdir(parents=True, exist_ok=True)
        with self.connect() as connection:
            connection.execute("PRAGMA journal_mode=WAL")
            connection.execute("BEGIN IMMEDIATE")
            # Storage mapping: payload -> audio, digest -> audio_sha256, output -> text.
            # Preserve the deployed STT schema for rollback; SQLite preserves the output's TEXT/BLOB type.
            connection.execute("""CREATE TABLE IF NOT EXISTS jobs (
                job_id TEXT PRIMARY KEY,
                worker_key TEXT NOT NULL,
                audio_sha256 TEXT,
                audio BLOB,
                text TEXT,
                state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'done', 'failed')),
                error TEXT,
                error_kind TEXT,
                expires_at REAL NOT NULL DEFAULT 0,
                run_until REAL,
                created_at REAL NOT NULL,
                updated_at REAL NOT NULL
            )""")
            columns = {row[1] for row in connection.execute("PRAGMA table_info(jobs)")}
            # Additive migration only: older STT images still read and write the same fields.
            for name, declaration in (
                ("audio_sha256", "TEXT"),
                ("error_kind", "TEXT"),
                ("expires_at", "REAL NOT NULL DEFAULT 0"),
                ("run_until", "REAL"),
            ):
                if name not in columns:
                    connection.execute(f"ALTER TABLE jobs ADD COLUMN {name} {declaration}")
            connection.execute("CREATE INDEX IF NOT EXISTS jobs_queue ON jobs(state, created_at)")
            connection.execute(
                "CREATE INDEX IF NOT EXISTS jobs_retention ON jobs(updated_at) WHERE state IN ('done', 'failed')"
            )
            connection.execute(
                "CREATE INDEX IF NOT EXISTS jobs_expiry ON jobs(expires_at) WHERE state='queued' AND expires_at>0"
            )
            if self.config.replay_inference:
                connection.execute(
                    "UPDATE jobs SET state='queued', run_until=NULL, updated_at=? WHERE state='running'", (time.time(),),
                )
            else:
                # The provider may already have processed and billed a request.
                connection.execute(
                    "UPDATE jobs SET state='failed', audio=NULL, error=?, error_kind='interrupted', "
                    "run_until=NULL, updated_at=? WHERE state='running' OR error_kind='unavailable'",
                    ("Voice synthesis was interrupted and will not be retried.", time.time()),
                )

    def enqueue(self, job_id: str, worker: str, submission: Submission, *, model_failed: bool) -> bool:
        payload, expires_at = submission.payload, submission.expires_at
        digest = hashlib.sha256(payload).hexdigest()
        with self.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            now = time.time()
            existing = connection.execute(
                "SELECT worker_key, audio_sha256, state, error_kind, expires_at FROM jobs WHERE job_id=?",
                (job_id,),
            ).fetchone()
            if existing is not None:
                owner, original_digest, state, error_kind, original_expiry = existing
                if owner != worker:
                    raise PermissionError("This job ID belongs to another worker.")
                if original_digest is not None and original_digest != digest:
                    raise ValueError("The same job ID was used for different input.")
                # Retransmitting a settled job needs storage, not inference.
                if state == "done" or (state == "failed" and error_kind != "unavailable"):
                    return False
            if model_failed:
                raise ModelInitializationFailed
            if expires_at and expires_at <= now:
                raise ValueError("This voice job has expired.")
            if existing is not None:
                if original_expiry and original_expiry <= now:
                    raise ValueError("This voice job has expired.")
                if state != "failed":
                    if not original_expiry and expires_at:
                        connection.execute(
                            "UPDATE jobs SET expires_at=? WHERE job_id=?",
                            (expires_at, job_id),
                        )
                    return False
            worker_count, total = connection.execute(
                "SELECT COUNT(CASE WHEN worker_key=? THEN 1 END), COUNT(*) FROM jobs "
                "WHERE state IN ('queued', 'running') AND (expires_at=0 OR expires_at>?)",
                (worker, now),
            ).fetchone()
            if worker_count >= 2 or total >= self.config.max_pending:
                raise OverflowError(f"{self.config.name} is busy; please retry shortly.")
            if existing is not None:
                connection.execute(
                    "UPDATE jobs SET state='queued', audio=?, audio_sha256=?, text=NULL, "
                    "error=NULL, error_kind=NULL, expires_at=?, updated_at=? WHERE job_id=?",
                    (payload, digest, expires_at, now, job_id),
                )
            else:
                connection.execute(
                    "INSERT INTO jobs(job_id, worker_key, audio_sha256, audio, "
                    "state, expires_at, created_at, updated_at) "
                    "VALUES (?, ?, ?, ?, 'queued', ?, ?, ?)",
                    (job_id, worker, digest, payload, expires_at, now, now),
                )
        return True

    def status(self, job_id: str, worker: str) -> JobStatus | None:
        with self.connect() as connection:
            row = connection.execute(
                "SELECT state, error, error_kind FROM jobs WHERE job_id=? AND worker_key=?",
                (job_id, worker),
            ).fetchone()
        return None if row is None else JobStatus(*row)

    def result(self, job_id: str, worker: str) -> InferenceResult | None:
        with self.connect() as connection:
            row = connection.execute(
                "SELECT text FROM jobs "
                "WHERE job_id=? AND worker_key=? AND state='done'",
                (job_id, worker),
            ).fetchone()
            return row[0] if row is not None and isinstance(row[0], (str, bytes)) else None

    def claim(self) -> tuple[str, Submission] | None:
        with self.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            now = time.time()
            job = connection.execute(
                "SELECT job_id, audio, expires_at FROM jobs "
                "WHERE state='queued' AND (expires_at=0 OR expires_at>?) ORDER BY created_at, job_id LIMIT 1",
                (now,),
            ).fetchone()
            if job is None:
                return None
            job_id, payload, expires_at = job
            # Client expiry controls admission and result retention, not process lifetime.
            run_until = now + self.config.execution_timeout
            connection.execute(
                "UPDATE jobs SET state='running', run_until=?, updated_at=? WHERE job_id=?",
                (run_until, now, job_id),
            )
            return job_id, Submission(payload, expires_at)

    def finish(self, job_id: str, output: InferenceResult | None, error: str | None, error_kind: str | None) -> None:
        with self.connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute(
                "SELECT run_until, expires_at FROM jobs WHERE job_id=? AND state='running'", (job_id,),
            ).fetchone()
            if row is None:
                return
            now = time.time()
            run_until, expires_at = row
            if now >= run_until:
                output, error, error_kind = None, self.timeout_error, "timeout"
            elif expires_at and now >= expires_at:
                output, error, error_kind = None, "The voice job expired during inference.", "expired"
            connection.execute(
                "UPDATE jobs SET state=?, audio=NULL, text=?, "
                "error=?, error_kind=?, run_until=NULL, updated_at=? WHERE job_id=?",
                ("done" if error is None else "failed", output, error, error_kind, now, job_id),
            )

    def fail_timed_out_jobs(self) -> bool:
        with self.connect() as connection:
            now = time.time()
            return connection.execute(
                "UPDATE jobs SET state='failed', audio=NULL, "
                "error=?, error_kind='timeout', run_until=NULL, updated_at=? "
                "WHERE state='running' AND run_until<=?",
                (self.timeout_error, now, now),
            ).rowcount > 0

    def fail_unstarted_jobs(self, error: str) -> None:
        with self.connect() as connection:
            connection.execute(
                "UPDATE jobs SET state='failed', audio=NULL, error=?, error_kind='model_initialization_failed', "
                "updated_at=? WHERE state='queued'",
                (error, time.time()),
            )

    def sweep_expired_jobs(self) -> bool:
        """Release expired inputs and prune completed results even when inference isn't running."""
        with self.connect() as connection:
            now = time.time()
            expired = connection.execute(
                "UPDATE jobs SET state='failed', audio=NULL, "
                "error=?, error_kind='expired', updated_at=? WHERE job_id IN ("
                "SELECT job_id FROM jobs WHERE state='queued' AND expires_at>0 AND expires_at<=? "
                "ORDER BY expires_at LIMIT ?)",
                ("The voice job expired before inference began.", now, now, RETENTION_BATCH),
            ).rowcount
            removed = connection.execute(
                "DELETE FROM jobs WHERE job_id IN (SELECT job_id FROM jobs "
                "WHERE state IN ('done', 'failed') AND updated_at<=? ORDER BY updated_at LIMIT ?)",
                (now - self.config.retention_days * 86_400, RETENTION_BATCH),
            ).rowcount
            return expired == RETENTION_BATCH or removed == RETENTION_BATCH


class Scheduler:
    def __init__(self, config: JobConfig, jobs: JobStore, load_inference: Callable[[], Inference]):
        self.config, self.jobs, self.load_inference = config, jobs, load_inference
        self.condition = threading.Condition()
        self.infer: Inference | None = None
        self.model_failed = False
        self.dispatcher = threading.Thread(target=self.dispatch, daemon=True)
        self.watchdog = threading.Thread(target=self.maintain_jobs, daemon=True)
        self.loader = threading.Thread(target=self.load_model, daemon=True)

    @property
    def model_failure_message(self) -> str:
        return f"The {self.config.model} model could not be initialized."

    def start(self) -> None:
        self.dispatcher.start()
        self.watchdog.start()
        self.loader.start()

    def is_alive(self) -> bool:
        return (self.dispatcher.is_alive() and self.watchdog.is_alive()
                and (self.loader.is_alive() or self.infer is not None or self.model_failed))

    def load_model(self) -> None:
        try:
            infer = self.load_inference()
        except Exception as error:
            with self.condition:
                # Publish the failure only after settling queued jobs, including legacy jobs without an expiry.
                self.jobs.fail_unstarted_jobs(self.model_failure_message)
                self.model_failed = True
            print(f"Could not initialize {self.config.model}: {error}", flush=True)
            return
        with self.condition:
            self.infer = infer
            self.condition.notify()

    def health(self) -> dict[str, bool]:
        with self.condition:
            return {"ready": self.infer is not None and self.dispatcher.is_alive(), "failed": self.model_failed}

    def enqueue(self, job_id: str, worker: str, submission: Submission) -> None:
        with self.condition:
            if self.jobs.enqueue(job_id, worker, submission, model_failed=self.model_failed):
                self.condition.notify()

    def dispatch(self) -> None:
        while True:
            with self.condition:
                while True:
                    infer = self.infer
                    if infer is not None:
                        job = self.jobs.claim()
                        if job is not None:
                            break
                    self.condition.wait()
            job_id, submission = job
            try:
                output = infer(submission)
                if not isinstance(output, (str, bytes)):
                    raise InvalidJobOutput("Voice inference must return text or bytes.")
            except Exception as error:
                if isinstance(error, InvalidJobInput):
                    error_kind = "invalid_input"
                elif isinstance(error, InvalidJobOutput):
                    error_kind = "invalid_output"
                else:
                    error_kind = "unavailable" if self.config.replay_inference else "inference_failed"
                detail = str(error)[:500] or f"{self.config.model} could not complete inference."
                self.jobs.finish(job_id, None, detail, error_kind)
            else:
                self.jobs.finish(job_id, output, None, None)

    def maintain_jobs(self) -> None:
        next_sweep = 0.0
        while True:
            time.sleep(1)
            if self.jobs.fail_timed_out_jobs():
                print(f"A {self.config.model} job exceeded its execution limit; restarting the service.", flush=True)
                # A native inference call cannot be safely interrupted inside its thread.
                os._exit(1)
            if time.monotonic() >= next_sweep and not self.jobs.sweep_expired_jobs():
                next_sweep = time.monotonic() + MAINTENANCE_INTERVAL


