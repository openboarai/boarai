# syntax=docker/dockerfile:1

# BoarAI — SOURCE channel image: the copied tree IS the install (no pip install
# of the package), so the update steward classifies it as `source` and updates
# it in place by swapping verified release archives. .git is excluded by
# .dockerignore, which is what makes this the source channel rather than git.

FROM python:3.12-slim

# tiktoken encoding cache lives in the data dir: downloaded once, reused
# across rebuilds instead of re-fetched per container.
# TZ is a POSIX string (glibc parses it without tzdata): UTC+8, no DST.
# Override at runtime with -e TZ=<posix string or IANA name>.
ENV PYTHONUNBUFFERED=1 \
    BOARAI_DATA_DIR=/data \
    TIKTOKEN_CACHE_DIR=/data/.tiktoken \
    PLAYWRIGHT_BROWSERS_PATH=/opt/playwright-browsers \
    TZ=CST-8

WORKDIR /opt/boarai

# Runtime dependencies only (aiohttp / pyyaml / aiofiles / tiktoken).
COPY requirements.txt ./
# pip cache mount: wheels persist between builds, this layer is cheap after
# the first build (COPY layers cache on file checksums anyway).
RUN --mount=type=cache,target=/root/.cache/pip \
    pip install -r requirements.txt

# Browser dependencies are part of the image and survive container recreation.
RUN apt-get update \
    && apt-get install -y --no-install-recommends libatomic1 fonts-noto-cjk \
    && pip install 'playwright>=1.58,<2' \
    && python -m playwright install --with-deps chromium \
    && rm -rf /var/lib/apt/lists/*

# The source tree (entry main.py + kernel boarai/ + resource tree boar/).
COPY main.py MANIFEST.in pyproject.toml README.md ./
COPY boarai ./boarai
COPY boar ./boar

CMD ["python", "main.py"]
