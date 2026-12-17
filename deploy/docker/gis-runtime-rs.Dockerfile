ARG CORE_BASE=gis-runtime-core:local
FROM ${CORE_BASE}
COPY rpms/rs/ /tmp/rs-rpms/
RUN dnf5 --disable-repo='*' -y install /tmp/rs-rpms/*.rpm && rm -rf /tmp/rs-rpms
CMD ["--profile", "gis-remote-sensing", "--no-open"]
