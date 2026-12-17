ARG CORE_BASE=registry.fedoraproject.org/fedora:43
FROM ${CORE_BASE}
# Build context supplies a complete, offline RPM closure and a released DSH artifact.
COPY rpms/core/ /tmp/core-rpms/
RUN dnf5 --disable-repo='*' -y install /tmp/core-rpms/*.rpm && rm -rf /tmp/core-rpms
COPY node /usr/local/bin/node
ADD offline-bundle/host.tar.gz /opt/dsh/
ENV DSH_HOME=/dsh-home GIS_WORKSPACE_ROOT=/workspace
WORKDIR /workspace
ENTRYPOINT ["/usr/local/bin/node", "/opt/dsh/lib/bin.js"]
CMD ["--profile", "gis-core", "--no-open"]
