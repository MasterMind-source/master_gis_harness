FROM gis-oci-cpu:v7
COPY opt/ /opt/
ENV PATH=/opt/python/bin:/usr/bin:/bin LD_LIBRARY_PATH=/opt/driver:/opt/python/lib \
    PYTORCH_CUDA_ALLOC_CONF=expandable_segments:False OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 \
    MKL_NUM_THREADS=1 YOLO_CONFIG_DIR=/tmp/ultralytics YOLO_OFFLINE=true YOLO_AUTOINSTALL=false \
    ULTRALYTICS_AUTOINSTALL=false PROJ_NETWORK=OFF MPLCONFIGDIR=/tmp/mpl
COPY yolo_detect.py /opt/yolo_detect.py
ENTRYPOINT ["/opt/python/bin/python3.12", "-IB", "/opt/approved.py"]
