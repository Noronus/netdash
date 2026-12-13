FROM node:22-bookworm-slim AS frontend
WORKDIR /build
COPY frontend/package*.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

FROM python:3.12-slim-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates iproute2 iputils-ping traceroute dnsutils tzdata \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/netdash
COPY backend/requirements-home.txt /tmp/requirements.txt
RUN pip install --no-cache-dir -r /tmp/requirements.txt
COPY backend/ /opt/netdash/backend/
COPY tools/home_setup.py /opt/netdash/tools/
COPY --from=frontend /build/dist /opt/netdash/www/
COPY extras/unraid/netdash.conf /opt/netdash/netdash.conf
ENV NETDASH_PLATFORM=home \
    NETDASH_BASE=/config \
    NETDASH_WWW=/opt/netdash/www \
    NETDASH_DATA=/config/data \
    NETDASH_CONF=/opt/netdash/netdash.conf \
    NETDASH_TLS_IPS=192.168.1.10 \
    PYTHONUNBUFFERED=1 \
    TZ=Europe/Berlin
EXPOSE 8098
CMD ["python", "backend/main.py"]
