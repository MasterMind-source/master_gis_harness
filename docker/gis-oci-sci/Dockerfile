FROM python:3.12-slim-bookworm@sha256:632b142d1919e68b62ff253ce73cec78dc0ea7ae7809f096f50e36311ac3d0b2

RUN sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources \
    && apt-get update \
    && apt-get install -y --no-install-recommends libgomp1=12.2.0-14+deb12u1 libstdc++6=12.2.0-14+deb12u1 fonts-droid-fallback=1:6.0.1r16-1.1 \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.lock /opt/gis/requirements.lock
RUN python3 -m pip --isolated --disable-pip-version-check install \
    --index-url https://pypi.org/simple --no-cache-dir --no-compile --only-binary=:all: \
    --require-hashes -r /opt/gis/requirements.lock \
    && python3 -m pip check

RUN groupadd --gid 1000 gis \
    && useradd --uid 1000 --gid 1000 --home-dir /tmp --no-create-home --no-log-init --shell /usr/sbin/nologin gis \
    && chmod 1777 /tmp
ENV HOME=/tmp LANG=C.UTF-8 PROJ_NETWORK=OFF PYTHONDONTWRITEBYTECODE=1 \
    MPLBACKEND=Agg MPLCONFIGDIR=/tmp/matplotlib XDG_CACHE_HOME=/tmp/.cache \
    OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 MKL_NUM_THREADS=1 NUMEXPR_NUM_THREADS=1
USER 1000:1000
CMD ["python3", "-IB"]
