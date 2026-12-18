# Fedora 43 runtime assembled offline from installed RPM files and verified archives.
FROM scratch
COPY rootfs/ /
ENV PATH=/usr/bin:/bin:/usr/sbin LANG=C.UTF-8 HOME=/tmp PROJ_NETWORK=OFF QT_QPA_PLATFORM=offscreen \
    OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 NUMBA_NUM_THREADS=1 NUMBA_CACHE_DIR=/tmp/numba \
    ITK_GLOBAL_DEFAULT_NUMBER_OF_THREADS=1 MKL_NUM_THREADS=1 NUMEXPR_NUM_THREADS=1
RUN ["/usr/bin/ldconfig"]
RUN ["/usr/bin/python3","-IB","-c","import os; os.chmod('/tmp',0o1777); os.chown('/pg',26,26); os.chmod('/pg',0o755)"]
USER 1000:1000
CMD ["/usr/bin/python3", "-IB"]
