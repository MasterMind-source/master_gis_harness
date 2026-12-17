ARG CORE_BASE=gis-runtime-core:local
FROM ${CORE_BASE}
COPY rpms/3d-cpu/ /tmp/3d-cpu-rpms/
RUN dnf5 --disable-repo='*' -y install /tmp/3d-cpu-rpms/*.rpm && rm -rf /tmp/3d-cpu-rpms
CMD ["--profile", "gis-3d-survey", "--no-open"]
