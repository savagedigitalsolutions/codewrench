"""Director speech worker. Tested with Kokoro-FastAPI v0.2.2's offline CUDA image."""

import asyncio
import gc
import re
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from typing import Literal

import numpy as np
import torch
import uvicorn
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import StreamingResponse
from kokoro import KModel, KPipeline
from loguru import logger
from pydantic import BaseModel, Field

logger.remove()  # Never log a caller's text.
MIB = 1024**2
VOICES = (
    "af_heart",
    "af_bella",
    "af_nova",
    "am_michael",
    "am_echo",
    "bf_emma",
    "bm_george",
)
ROOT = "/app/api/src/"
torch.set_num_threads(3)
torch.set_num_interop_threads(1)


class Speech(BaseModel):
    input: str = Field(min_length=1, max_length=2400)
    model: Literal["kokoro"] = "kokoro"
    voice: str = "af_heart"
    speed: float = Field(default=1.0, ge=0.75, le=1.5)
    response_format: Literal["pcm"] = "pcm"
    stream: Literal[True] = True


def sentences(text):
    # Avoid breaking titles, initials and spoken abbreviations.
    start = 0
    for sep in re.finditer(r"(?<=[.!?])\s+", text):
        part = text[start : sep.start()]
        if re.search(
            r"\b(?:[a-z]|mr|ms|mrs|dr|prof|st|jr|sr|etc|vs)\.$", part, re.IGNORECASE
        ):
            continue
        if len(part) >= 20:
            yield part
            start = sep.end()
    if text[start:]:
        yield text[start:]


class Worker:
    def __init__(self):
        self.gpu = None
        self.retry = 0
        self.cpu = self.load()
        # phonemizer loads private copies of libespeak during startup. Keep
        # /tmp noexec and allow only this isolated tmpfs for those copies.
        old_temp = tempfile.tempdir
        try:
            tempfile.tempdir = "/phonetics"
            self.pipelines = {
                k: KPipeline(lang_code=k, model=self.cpu) for k in ("a", "b")
            }
            for pipeline in self.pipelines.values():
                if not pipeline.g2p("Siobhan")[0].strip():
                    raise RuntimeError("Name pronunciation unavailable")
        finally:
            tempfile.tempdir = old_temp
        self.allowed = torch.cuda.is_available()
        if self.allowed:
            try:
                torch.cuda.set_per_process_memory_fraction(
                    min(
                        0.087,
                        896 * MIB / torch.cuda.get_device_properties(0).total_memory,
                    )
                )
            except RuntimeError:
                self.allowed = False
        for v in ("af_heart", "bf_emma"):
            self.synthesize("The voice service is ready.", v, 1.0)

    @staticmethod
    def load():
        return KModel(
            config=ROOT + "models/v1_0/config.json",
            model=ROOT + "models/v1_0/kokoro-v1_0.pth",
        ).eval()

    def free_mib(self):
        return torch.cuda.mem_get_info()[0] // MIB

    def pressure(self, free):
        # Protect 1450 MiB even if a later sentence fills our allocator.
        remaining = max(0, 896 - torch.cuda.memory_reserved() // MIB)
        return free < 1450 + remaining

    def release(self):
        self.gpu = None
        self.retry = time.monotonic() + 30
        try:
            gc.collect()
            torch.cuda.empty_cache()
        except RuntimeError:
            self.allowed = False

    def manage(self):
        # Reclaim memory while idle, and warm up outside a request when possible.
        if self.gpu is not None:
            try:
                if self.pressure(self.free_mib()):
                    self.release()
            except RuntimeError:
                self.release()
        elif self.allowed and time.monotonic() >= self.retry:
            try:
                if self.free_mib() >= 2450:
                    self.synthesize("The voice service is ready.", "af_heart", 1.0)
            except RuntimeError:
                self.release()

    def select(self):
        if self.allowed and time.monotonic() >= self.retry:
            free = self.free_mib()
            if self.gpu is not None and self.pressure(free):
                self.release()
            elif self.gpu is None and free >= 2450:
                self.gpu = self.load().cuda()
        return self.gpu if self.gpu is not None else self.cpu

    @torch.inference_mode()
    def render(self, model, text, v, speed):
        output = self.pipelines[v[0]](
            text, voice=ROOT + "voices/v1_0/" + v + ".pt", speed=speed, model=model
        )
        pcm = [
            item.audio.detach().cpu().numpy()
            for item in output
            if item.audio is not None
        ]
        if not pcm:
            raise ValueError("No speech")
        samples = np.concatenate(pcm)
        if not np.isfinite(samples).all() or np.max(np.abs(samples)) < 0.001:
            raise ValueError("Invalid speech")
        return (np.clip(samples, -0.999, 0.999) * 32767).astype("<i2").tobytes()

    def synthesize(self, text, voice, speed):
        try:
            model = self.select()
            if model is not self.cpu:
                return self.render(model, text, voice, speed), "gpu"
        except RuntimeError as error:
            print("CUDA unavailable", type(error).__name__, flush=True)
            # Nothing from this sentence has left the process yet.
            model = None
        # Release after the exception traceback and local model drop their
        # tensors. Otherwise empty_cache cannot return those blocks to CUDA.
        if model is None:
            self.release()
        return self.render(self.cpu, text, voice, speed), "cpu"


pool = ThreadPoolExecutor(max_workers=1)


async def run(fn, *args):
    return await asyncio.get_running_loop().run_in_executor(pool, fn, *args)


@asynccontextmanager
async def lifespan(app):
    app.state.worker = await run(Worker)
    app.state.inflight = 0

    async def manage_memory():
        while True:
            await asyncio.sleep(5)
            if not app.state.inflight and app.state.worker.allowed:
                await run(app.state.worker.manage)

    monitor = asyncio.create_task(manage_memory())
    try:
        yield
    finally:
        monitor.cancel()
        await asyncio.gather(monitor, return_exceptions=True)
        pool.shutdown(wait=True, cancel_futures=True)


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


@app.get("/health")
async def health():
    return {
        "status": "healthy",
        "inflight": app.state.inflight,
        "backend": "gpu" if app.state.worker.gpu is not None else "cpu",
    }


@app.post("/v1/audio/speech")
async def speak(body: Speech, request: Request):
    text = " ".join(body.input.split())
    if body.voice not in VOICES or not any(c.isalnum() for c in text):
        raise HTTPException(400, "Unsupported voice or empty text")
    if app.state.inflight >= 4:
        raise HTTPException(503, "Speech worker busy")
    app.state.inflight += 1
    chunks = iter(sentences(text))
    worker = app.state.worker
    # One inference thread, with fairness at sentence boundaries. A cancelled
    # request must not hold up the remaining callers for the rest of its text.
    try:
        if await request.is_disconnected():
            raise HTTPException(499, "Disconnected")
        first, backend = await run(
            worker.synthesize, next(chunks), body.voice, body.speed
        )
    except ValueError:
        app.state.inflight -= 1
        raise HTTPException(400, "No audible speech") from None
    except BaseException:
        app.state.inflight -= 1
        raise

    async def generate():
        yield first
        for phrase in chunks:
            if await request.is_disconnected():
                break
            pcm, _ = await run(worker.synthesize, phrase, body.voice, body.speed)
            yield pcm

    class Playback(StreamingResponse):
        async def __call__(self, scope, receive, send):
            try:
                await super().__call__(scope, receive, send)
            finally:
                app.state.inflight -= 1

    return Playback(
        generate(),
        media_type="application/octet-stream",
        headers={"X-Voice-Backend": backend, "Cache-Control": "no-store"},
    )


if __name__ == "__main__":
    import os

    socket_path = "/run/cw-voice/worker.sock"
    if os.path.exists(socket_path):
        os.unlink(socket_path)
    uvicorn.run(
        app,
        uds=socket_path,
        access_log=False,
        log_level="error",
        limit_concurrency=16,
        timeout_keep_alive=2,
    )
