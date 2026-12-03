# The guest: Ubuntu 24.04 on arm64, with its own kernel, and the toolchain the
# xnulinux modules are built against.
#
# WHY THE KERNEL IS INSTALLED HERE AND NOT TAKEN FROM THE HOST: fki.ko and
# xnu.ko are built against the running kernel's headers. Building them in the
# same image that supplies the kernel is what makes that match structural
# instead of a thing to remember.
ARG BASE_IMAGE=ubuntu:24.04
FROM ${BASE_IMAGE}

ARG XNULINUX_PIN
ARG XNULINUX_URL=https://github.com/AFK-surf/xnulinux

ENV DEBIAN_FRONTEND=noninteractive

# systemd's maintainer scripts must not try to reach a bus that does not exist
# while the image is being built.
RUN printf '#!/bin/sh\nexit 101\n' >/usr/sbin/policy-rc.d && chmod 0755 /usr/sbin/policy-rc.d

# MODULES=most, not dep. The initramfs is generated in a container whose /sys is
# the host's; "dep" walks that /sys and would copy the host's modules for a
# guest kernel, producing a disk that panics before it can find its root.
RUN mkdir -p /etc/initramfs-tools/conf.d \
    && printf 'MODULES=most\nCOMPRESS=gzip\n' >/etc/initramfs-tools/conf.d/ezil-poc.conf

# linux-generic pulls the image, the matching headers and modules-extra (which
# is where hfsplus lives); build-essential plus the kernel headers is what
# `make -C /lib/modules/$(uname -r)/build M=... modules` needs.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        systemd \
        systemd-sysv \
        init \
        udev \
        dbus \
        linux-generic \
        initramfs-tools \
        e2fsprogs \
        hfsprogs \
        gdisk \
        uuid-runtime \
        kmod \
        util-linux \
        build-essential \
        flex \
        bison \
        libelf-dev \
        libssl-dev \
        git \
        curl \
        ca-certificates \
        jq \
        python3 \
        sudo \
        iproute2 \
        netbase \
        less \
        nano \
        tzdata \
    && rm -rf /var/lib/apt/lists/*

# The files a bootable system needs and a container image does not.
# /etc/resolv.conf is not one of them: BuildKit bind-mounts it read-only during
# every RUN, so the agent writes it at boot instead (guest/agent.sh).
RUN echo ezil-xnulinux >/etc/hostname \
    && : >/etc/machine-id \
    && printf '/dev/vda / ext4 defaults 0 1\n' >/etc/fstab

COPY networkd/10-ezil.network /etc/systemd/network/10-ezil.network
COPY ezil-poc-agent.service /etc/systemd/system/ezil-poc-agent.service
COPY agent.sh /opt/ezil-poc/agent.sh
COPY topwin/ /opt/ezil-poc/topwin/

# Enabling units by symlink rather than `systemctl enable`: there is no running
# systemd in the build. ttyAMA0 is masked so nothing competes with the agent for
# the console, and ttyAMA1 is the agent's operator channel for `./poc boot`:
# a getty there would read the same bytes the agent is reading.
RUN chmod 0755 /opt/ezil-poc/agent.sh \
    && mkdir -p /etc/systemd/system/multi-user.target.wants /etc/systemd/system/getty.target.wants \
    && ln -sf /lib/systemd/system/systemd-networkd.service \
        /etc/systemd/system/multi-user.target.wants/systemd-networkd.service \
    && ln -sf /etc/systemd/system/ezil-poc-agent.service \
        /etc/systemd/system/multi-user.target.wants/ezil-poc-agent.service \
    && ln -sf /dev/null /etc/systemd/system/serial-getty@ttyAMA0.service \
    && ln -sf /dev/null /etc/systemd/system/serial-getty@ttyAMA1.service

# The upstream tree at the pinned commit, shallow: the guest builds modules
# against it and runs its boot scripts. Nothing from it is copied into this
# repository; this is a fetch at build time from the upstream URL.
RUN set -e; \
    for attempt in 1 2 3; do \
        rm -rf /opt/xnulinux; \
        git init -q /opt/xnulinux; \
        cd /opt/xnulinux; \
        git remote add origin "$XNULINUX_URL"; \
        if git fetch -q --depth 1 origin "$XNULINUX_PIN" && git checkout -q --detach FETCH_HEAD; then break; fi; \
        echo "xnulinux fetch failed (attempt $attempt), retrying"; \
        sleep 15; \
    done; \
    test "$(git rev-parse HEAD)" = "$XNULINUX_PIN"; \
    printf '%s\n' "$XNULINUX_PIN" >/opt/xnulinux/COMMIT

# A booted guest must have everything the first stage checks, so fail the build
# rather than the boot.
RUN test -n "$(find /boot -maxdepth 1 -name 'vmlinuz-*' -print -quit)" \
    && test -n "$(find /boot -maxdepth 1 -name 'initrd.img-*' -print -quit)"

CMD ["/bin/bash"]
