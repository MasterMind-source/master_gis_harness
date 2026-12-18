FROM debian:bookworm-slim
# Keep the GDAL worker and SAGA's private loader off Debian's system search path.
COPY rootfs/ /
ENV PATH=/usr/bin:/bin LANG=C.UTF-8 HOME=/tmp PROJ_NETWORK=OFF SAGA_TLB=/saga/tools OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1
USER 1000:1000
CMD ["saga_cmd", "--version"]
