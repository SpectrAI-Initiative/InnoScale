FROM python:3.14-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends fonts-noto-cjk libxext6 libxrender1 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY diagram.py illustration.py render.py server.py structure.py ./

ENV MPLCONFIGDIR=/tmp/plot-matplotlib PYTHONDONTWRITEBYTECODE=1 MPLBACKEND=Agg
USER 65532:65532
EXPOSE 8000
CMD ["python", "-m", "uvicorn", "server:app", "--host", "0.0.0.0", "--port", "8000"]
