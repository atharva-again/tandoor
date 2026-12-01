#!/usr/bin/env python3
"""Shruti model adapter for the local voice-job runtime."""

import hashlib
import os
import subprocess
import tempfile
from pathlib import Path
from typing import Callable

from voice_http import HttpConfig, serve
from voice_jobs import InvalidJobInput, JobConfig, Submission

MODEL_PATH = os.environ.get("SHRUTI_MODEL_PATH", "/opt/models/shruti.cact")
MODEL_SHA256 = "b189e954aaed4a9fd41acbad3ac05e486381e96325b22a4c695b9ea5153d7065"


def load_inference() -> Callable[[Submission], str]:
    from cactus import Whistle

    with open(MODEL_PATH, "rb") as model_file:
        if hashlib.file_digest(model_file, "sha256").hexdigest() != MODEL_SHA256:
            raise RuntimeError("Pinned Shruti model checksum did not match.")
    model = Whistle(MODEL_PATH)

    def transcribe(job: Submission) -> str:
        try:
            with tempfile.TemporaryDirectory(prefix="tandoor-stt-") as directory:
                source = Path(directory) / "voice.oga"
                wav = Path(directory) / "voice.wav"
                source.write_bytes(job.payload)
                subprocess.run(
                    ["ffmpeg", "-nostdin", "-v", "error", "-y", "-i", source,
                     "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wav],
                    check=True, timeout=120, capture_output=True,
                )
                result = model.transcribe(str(wav))
                return result.get("text", "").strip() if isinstance(result, dict) else ""
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired, OSError) as error:
            raise InvalidJobInput(str(error) or "The audio could not be decoded.") from error

    return transcribe


if __name__ == "__main__":
    serve(
        JobConfig(
            name="STT",
            model="Shruti",
            database=Path(os.environ.get("TANDOOR_STT_DATABASE", "/tandoor/stt-data/jobs.sqlite3")),
            max_pending=64,
            execution_timeout=120,
            retention_days=30,
        ),
        load_inference,
        HttpConfig(
            identities=Path(os.environ.get("TANDOOR_STT_IDENTITY_DIR", "/tandoor/identities")),
            port=int(os.environ.get("TANDOOR_STT_PORT", "8000")),
            max_handlers=80,
            max_input_bytes=20 * 1024 * 1024,
            result_content_type="text/plain; charset=utf-8",
            inline_transcript=True,
        ),
    )
