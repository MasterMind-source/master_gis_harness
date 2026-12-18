FROM gis-oci-cpu:v7
COPY opt/ /opt/
ENV PATH=/opt/python/bin:/usr/bin:/bin LD_LIBRARY_PATH=/opt/driver:/opt/python/lib \
    PYTORCH_CUDA_ALLOC_CONF=expandable_segments:False OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 \
    MKL_NUM_THREADS=1 YOLO_CONFIG_DIR=/tmp/yolo YOLO_OFFLINE=true MPLCONFIGDIR=/tmp/mpl
ENTRYPOINT ["/opt/python/bin/python3.12", "-IB", "/opt/approved.py"]
