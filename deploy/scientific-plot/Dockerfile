FROM python:3.14-slim

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY render.py server.py ./

ENV MPLCONFIGDIR=/tmp/plot-matplotlib PYTHONDONTWRITEBYTECODE=1 MPLBACKEND=Agg
USER 65532:65532
EXPOSE 8000
CMD ["python", "-m", "uvicorn", "server:app", "--host", "0.0.0.0", "--port", "8000"]
