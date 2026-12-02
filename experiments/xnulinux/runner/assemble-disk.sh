#!/usr/bin/env bash
# Assembles the guest's boot disk from the exported ARM64 filesystem.
#
#   assemble-disk.sh ROOTFS.tar OUT_DIR SIZE_MB
#
# Runs as root inside the runner image, with the work directory at /work.
#
# WHY `mke2fs -d` AND NOT A LOOP MOUNT: a loop mount needs CAP_SYS_ADMIN and
# /dev/loop-control, and the whole point of a container runner is that the PoC
# does not ask the host for privileges. `mke2fs -d` reads the staging tree and
# writes the filesystem itself; since this process is root, ownership, modes and
# setuid bits are copied as they are in the image.
set -euo pipefail

rootfs=$1
outdir=$2
size_mb=$3

[ -s "$rootfs" ] || {
    echo "assemble-disk: $rootfs is missing or empty" >&2
    exit 1
}
mkdir -p "$outdir"

staging=$(mktemp -d)
trap 'rm -rf "$staging"' EXIT

echo "assemble-disk: unpacking the guest filesystem"
tar -xf "$rootfs" -C "$staging" --numeric-owner --xattrs --acls

kernel=$(find "$staging/boot" -maxdepth 1 -name 'vmlinuz-*' | sort -V | tail -1)
initrd=$(find "$staging/boot" -maxdepth 1 -name 'initrd.img-*' | sort -V | tail -1)
[ -n "$kernel" ] || {
    echo "assemble-disk: no /boot/vmlinuz-* in the image: linux-image-generic did not install" >&2
    exit 1
}
[ -n "$initrd" ] || {
    echo "assemble-disk: no /boot/initrd.img-* in the image: initramfs-tools did not run" >&2
    exit 1
}

cp -f "$kernel" "$outdir/Image"
cp -f "$initrd" "$outdir/initrd.img"
# The guest's kernel release, read from the file name. `uname -r` inside an
# emulated container returns the *host's* kernel, which is how this manifest
# first came to claim a Ubuntu 24.04 guest ran 7.0.0-44-generic.
basename "$kernel" | sed 's/^vmlinuz-//' >"$outdir/kernel-release"

# The inputs are baked into the disk rather than passed at boot: the guest has
# no shared filesystem, and a second QEMU process must see exactly what the
# first one saw.
if [ -d /work/inputs ]; then
    mkdir -p "$staging/opt/ezil-poc/inputs"
    cp -a /work/inputs/. "$staging/opt/ezil-poc/inputs"/
fi

echo "assemble-disk: writing ${size_mb} MB ext4"
truncate -s "${size_mb}M" "$outdir/linux-root.ext4"
mke2fs -q -t ext4 -F -b 4096 -L ezilroot -d "$staging" "$outdir/linux-root.ext4"

echo "assemble-disk: $(basename "$kernel") / $(basename "$initrd") / $(du -h "$outdir/linux-root.ext4" | cut -f1)"
