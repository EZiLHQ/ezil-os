# The runner image: full-system QEMU for ARM64, on the host's own architecture.
#
# WHY A CONTAINER AND NOT "install qemu on your machine": the PoC needs one
# exact QEMU build, the disk tools that go with it, and nothing else from the
# host. Putting them in an image means the version is recorded in the manifest
# and cannot differ between a laptop and CI.
#
# qemu-system-arm is the Debian/Ubuntu package that also ships
# /usr/bin/qemu-system-aarch64; there is no separate qemu-system-aarch64 package
# on amd64. TCG is the only accelerator used: no /dev/kvm, no privileges.
ARG BASE_IMAGE=ubuntu:24.04
FROM ${BASE_IMAGE}

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        qemu-system-arm \
        qemu-utils \
        e2fsprogs \
        jq \
        python3 \
        tar \
        xz-utils \
        ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY assemble-disk.sh /opt/poc/assemble-disk.sh
COPY bridge.py /opt/poc/bridge.py
RUN chmod 0755 /opt/poc/assemble-disk.sh

WORKDIR /work
