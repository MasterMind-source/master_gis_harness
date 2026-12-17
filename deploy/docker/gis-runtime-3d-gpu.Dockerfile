# Offline CUDA userspace above the pinned GIS CPU image. Supply the admitted RPM closure.
ARG CPU_BASE=gis-runtime-3d-cpu:local
FROM ${CPU_BASE}
COPY rpms/3d-gpu/ /tmp/3d-gpu-rpms/
RUN dnf5 --disable-repo='*' -y install /tmp/3d-gpu-rpms/*.rpm && rm -rf /tmp/3d-gpu-rpms
# CUDA is opt-in after release verification. The inherited DSH entrypoint uses the CPU profile.
ENV CUDA_VISIBLE_DEVICES=""
CMD ["--profile", "gis-3d-survey", "--no-open"]
