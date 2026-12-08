# EBRM OCR service: PP-OCRv5 mobile (PaddleOCR 3.x, CPU) behind FastAPI. E2E internal-network container; PORT defaults to 8080.
FROM python:3.12-slim-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends libgomp1 libgl1 libglib2.0-0 \
  && rm -rf /var/lib/apt/lists/*
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PADDLE_PDX_CACHE_HOME=/opt/paddlex
RUN useradd -m -u 1001 ocr
WORKDIR /srv
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY engine.py routing.py main.py ./
# Bake both models into the image: download them now, into the same PADDLE_PDX_CACHE_HOME the runtime uses.
RUN python -c "import engine; engine.load_pipelines()" \
  && test -d /opt/paddlex/official_models/devanagari_PP-OCRv5_mobile_rec \
  && test -d /opt/paddlex/official_models/PP-OCRv5_mobile_rec \
  && chown -R ocr /opt/paddlex
# Models are local from here on: skip the model-host connectivity check at startup.
ENV PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK=True PORT=8080 OCR_CPU_THREADS=4 OCR_WORKERS=1
USER ocr
EXPOSE 8080
# One process; OCR_WORKERS pipeline sets inside it read pages in parallel (main.py).
CMD ["sh", "-c", "exec uvicorn main:app --host 0.0.0.0 --port ${PORT} --workers 1 --no-access-log"]
