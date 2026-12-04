# Darling: a Mach-O loader for Linux, in the same shape as EZiL's desktop container.
#
# Ubuntu 24.04 amd64 because that is what upstream publishes: the release debs are
# built for noble/amd64 and there is no arm64 build. The i386 architecture is
# enabled because darling-core needs libc6-i386.
#
# No kernel module is installed and none is needed: Darling runs Mach-O binaries in
# userspace, with darlingserver playing the role wineserver plays for Wine.

FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive

ARG DARLING_RELEASE=v0.1.20260608
ARG DARLING_ZIP=debs_20260608.zip
# Pinned so a replaced release asset cannot silently change what this builds.
ARG DARLING_ZIP_SHA256=27469ef3932da2e91dd7fb34b70e3628a3e54b7af9fb5480051f44af35eca1fd

# i386: libc6-i386 is a darling-core dependency. The rest of this layer is the
# X11 screen the PoC captures and the tools needed to inspect what it built.
RUN dpkg --add-architecture i386 \
 && apt-get update \
 && apt-get install -y --no-install-recommends \
        ca-certificates curl unzip \
        xvfb x11-utils imagemagick \
        procps psmisc file binutils less \
 && rm -rf /var/lib/apt/lists/*

# The debs, and the dependencies they declare, from Ubuntu's own archive.
RUN curl -fsSL -o /tmp/"$DARLING_ZIP" \
        "https://github.com/darlinghq/darling/releases/download/$DARLING_RELEASE/$DARLING_ZIP" \
 && echo "$DARLING_ZIP_SHA256  /tmp/$DARLING_ZIP" | sha256sum -c - \
 && mkdir -p /tmp/debs \
 && unzip -q /tmp/"$DARLING_ZIP" -d /tmp/debs \
 && apt-get update \
 && find /tmp/debs -name '*.deb' -print0 | xargs -0 apt-get install -y --no-install-recommends \
 && rm -rf /tmp/debs /tmp/"$DARLING_ZIP" /var/lib/apt/lists/*

# Darling's prefix is an overlayfs mount it creates per user, so the container runs
# unprivileged and owns its own home. Root is not supported upstream.
# uid 1000 because the base image's `ubuntu` user holds it and the worker maps the
# container user to the caller's own uid.
RUN userdel -r ubuntu 2>/dev/null; useradd --create-home --uid 1000 --shell /bin/bash darling
USER darling
ENV HOME=/home/darling

# A prefix built at image time would be wasted: the overlay is created by the first
# process that needs it. Left to the first run so a broken prefix is visible there.
WORKDIR /home/darling

CMD ["sleep", "infinity"]
