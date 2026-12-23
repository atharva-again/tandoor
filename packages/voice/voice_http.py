"""Authenticated HTTP interface to the local voice-job scheduler."""

import hashlib
import json
import threading
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Callable
from urllib.parse import unquote, urlparse

from voice_jobs import Inference, InvalidJobInput, JobConfig, JobStore, ModelInitializationFailed, Scheduler, Submission

JOBS_PREFIX = "/v1/jobs/"
RESULT_SUFFIX = "/result"


@dataclass(frozen=True, kw_only=True)
class HttpConfig:
    identities: Path
    port: int
    max_handlers: int
    max_input_bytes: int
    result_content_type: str
    inline_transcript: bool = False
    validate_input: Callable[[bytes], None] | None = None


def worker_identity(directory: Path, authorization: str) -> str | None:
    digest = hashlib.sha256(authorization.removeprefix("Bearer ").encode()).hexdigest()
    for path in directory.glob("*.json"):
        try:
            record = json.loads(path.read_text())
        except (OSError, ValueError):
            continue
        if isinstance(record, dict) and record.get("tokenHash") == digest:
            worker = record.get("workerKey")
            if isinstance(worker, str) and worker:
                return worker
    return None


class BoundedHTTPServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, port: int, handler: type[BaseHTTPRequestHandler], limit: int):
        self.request_queue_size = limit
        self.slots = threading.BoundedSemaphore(limit)
        super().__init__(("0.0.0.0", port), handler)

    def process_request(self, request, address):
        if not self.slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, address)
        except Exception:
            self.slots.release()
            raise

    def process_request_thread(self, request, address):
        try:
            super().process_request_thread(request, address)
        finally:
            self.slots.release()


def serve(config: JobConfig, load_inference: Callable[[], Inference], http: HttpConfig) -> None:
    jobs = JobStore(config)
    scheduler = Scheduler(config, jobs, load_inference)

    class Handler(BaseHTTPRequestHandler):
        server_version = f"Tandoor{config.name}/1"

        def do_GET(self) -> None:
            path = urlparse(self.path).path
            if path == "/health":
                self.send_json(200, scheduler.health())
                return
            result_route = path.startswith(JOBS_PREFIX) and path[len(JOBS_PREFIX):].endswith(RESULT_SUFFIX)
            job = self.authorize_job(path.removesuffix(RESULT_SUFFIX) if result_route else path)
            if job is None:
                return
            if result_route:
                output = jobs.result(*job)
                if output is None:
                    self.send_error(404)
                else:
                    body = output.encode("utf-8") if isinstance(output, str) else output
                    self.send_payload(200, body, http.result_content_type)
                return
            self.send_job_status(*job)

        def send_job_status(self, job_id: str, worker: str) -> None:
            status = jobs.status(job_id, worker)
            if status is None:
                self.send_error(404)
                return
            value: dict[str, str | bool] = {"state": status.state}
            if status.state == "failed":
                value["error"] = status.error or f"{config.model} could not complete inference."
                value["retryable"] = status.error_kind == "unavailable"
            elif status.state == "done" and http.inline_transcript:
                # Deployed STT clients read the transcript from the status envelope.
                transcript = jobs.result(job_id, worker)
                if transcript is None:
                    self.send_error(404)
                    return
                if not isinstance(transcript, str):
                    self.send_error(500, "Expected a text transcript.")
                    return
                value["text"] = transcript
            self.send_json(200, value)

        def do_PUT(self) -> None:
            job = self.authorize_job(urlparse(self.path).path)
            if job is None:
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                self.send_error(400)
                return
            if length <= 0 or length > http.max_input_bytes:
                self.send_error(413)
                return
            body = self.rfile.read(length)
            if len(body) != length:
                self.send_error(400)
                return
            try:
                expires_at = 0.0  # Legacy STT clients omit the header.
                deadline = self.headers.get("X-Tandoor-Job-Deadline-Ms")
                if deadline is not None:
                    milliseconds = int(deadline)
                    if not 0 < milliseconds < 2**53:
                        raise InvalidJobInput("A valid voice job deadline is required.")
                    expires_at = milliseconds / 1000
                if http.validate_input is not None:
                    http.validate_input(body)
                scheduler.enqueue(*job, Submission(body, expires_at))
            except OverflowError as error:
                self.send_json(429, {"error": str(error)})
            except ValueError as error:
                self.send_json(422, {"error": str(error)})
            except PermissionError as error:
                self.send_json(403, {"error": str(error)})
            except ModelInitializationFailed:
                self.send_json(503, {
                    "code": "model_initialization_failed",
                    "error": scheduler.model_failure_message,
                })
            except RuntimeError as error:
                self.send_json(503, {"error": str(error)[:500]})
            except Exception as error:
                self.send_json(500, {"error": str(error)[:500]})
            else:
                self.send_json(202, {"accepted": True})

        def authorize_job(self, path: str) -> tuple[str, str] | None:
            job_id = unquote(path[len(JOBS_PREFIX):]) if path.startswith(JOBS_PREFIX) else ""
            if not job_id or len(job_id) > 256 or "/" in job_id:
                self.send_error(404)
                return None
            worker = worker_identity(http.identities, self.headers.get("Authorization", ""))
            if worker is None:
                self.send_error(401)
                return None
            return job_id, worker

        def send_json(self, status: int, value: dict[str, str | bool]) -> None:
            self.send_payload(status, json.dumps(value, ensure_ascii=False).encode(), "application/json; charset=utf-8")

        def send_payload(self, status: int, body: bytes, content_type: str) -> None:
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, fmt: str, *args) -> None:
            if self.path != "/health":
                super().log_message(fmt, *args)

    with BoundedHTTPServer(http.port, Handler, http.max_handlers) as server:
        scheduler.start()
        server_thread = threading.Thread(target=server.serve_forever, daemon=True)
        server_thread.start()
        try:
            while server_thread.is_alive():
                server_thread.join(timeout=1)
                if not scheduler.is_alive():
                    raise RuntimeError(f"The {config.name} scheduler stopped; exiting so Podman can restart it.")
        finally:
            server.shutdown()
