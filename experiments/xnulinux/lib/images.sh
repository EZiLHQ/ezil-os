#!/usr/bin/env bash
# ./poc build and ./poc clean: the two images, the guest's boot disk, the inputs.
#
# The disk is assembled with `mke2fs -d`, not by mounting a loop device: the
# assembly runs in a container and a loop mount there would need privileges the
# harness should not ask for. Ownership and setuid bits survive because the
# container writes as root.

cmd_build() {
    parse_common_args "$@"
    need_docker
    need_buildx
    have jq || die "jq is not installed (sudo apt-get install -y jq)"
    mkdir_p "$POC_WORKDIR/images" "$POC_WORKDIR/disks/base" "$POC_WORKDIR/runs" "$(poc_inputs)"

    build_runner
    build_guest
    verify_platforms
    stage_inputs
    build_disk
    write_build_manifest
    log "build: done; next is ./poc smoke"
}

build_runner() {
    log "build: the runner image (linux/$POC_HOST_ARCH, QEMU and the disk tools, native)"
    docker buildx build --platform "linux/$POC_HOST_ARCH" --load --progress=plain \
        --build-arg "BASE_IMAGE=$POC_BASE_IMAGE" \
        -t "$POC_RUNNER_TAG" -f "$POC_ROOT/runner/Dockerfile" "$POC_ROOT/runner" ||
        die "the runner image did not build"
}

build_guest() {
    log "build: the guest image (linux/arm64, Ubuntu 24.04 with its own kernel)"
    docker buildx build --platform linux/arm64 --load --progress=plain \
        --build-arg "BASE_IMAGE=$POC_BASE_IMAGE" \
        --build-arg "XNULINUX_PIN=$POC_XNULINUX_PIN" \
        --build-arg "XNULINUX_URL=$POC_UPSTREAM_URL" \
        -t "$POC_GUEST_TAG" -f "$POC_ROOT/guest/Dockerfile" "$POC_ROOT/guest" ||
        die "the guest image did not build"
}

# A build that produced the wrong architecture is a build that will boot into an
# exec-format error ten minutes later. Check it here, where it is cheap.
verify_platforms() {
    local tag want actual
    for pair in "$POC_RUNNER_TAG linux/$POC_HOST_ARCH" "$POC_GUEST_TAG linux/arm64"; do
        tag=$pair
        tag=${pair%% *}
        want=${pair##* }
        actual=$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$tag" 2>/dev/null) ||
            die "the image $tag is missing after its build reported success"
        [ "$actual" = "$want" ] || die "$tag is $actual, expected $want"
        log "build: $tag is $actual"
    done
}

# The two inputs the PoC cannot make for itself. kc-free.bin is a kernel
# collection built from XNU sources with Apple's toolchain; the PureDarwin
# image comes from the fork's Nix build. Both are documented in README.md,
# "What you supply". They are baked into the guest disk so both boots see them.
stage_inputs() {
    local dest
    dest=$(poc_inputs)
    mkdir_p "$dest"
    if [ -n "$OPT_KIT" ]; then
        rm -rf "$dest/kit"
        mkdir_p "$dest/kit"
        if [ -d "$OPT_KIT" ]; then
            cp -a "$OPT_KIT"/. "$dest/kit"/
        elif [ -f "$OPT_KIT" ]; then
            tar -xf "$OPT_KIT" -C "$dest/kit"
        else
            die "--kit $OPT_KIT does not exist"
        fi
        [ -f "$dest/kit/kc-free.bin" ] || die "--kit $OPT_KIT holds no kc-free.bin (README.md, \"What you supply\")"
        log "build: kit staged ($(du -sh "$dest/kit" | cut -f1))"
    elif [ -d "$dest/kit" ]; then
        log "build: no --kit given; keeping the kit already staged"
    fi

    if [ -n "$OPT_PUREDARWIN_IMAGE" ]; then
        [ -f "$OPT_PUREDARWIN_IMAGE" ] || die "--puredarwin-image $OPT_PUREDARWIN_IMAGE does not exist"
        # The guest's prepare_disk prefers a ready disk over an image, so a disk
        # left by an earlier build would silently win over the image given now.
        rm -f "$dest/puredarwin.img" "$dest/puredarwin.conf"
        cp --reflink=auto "$OPT_PUREDARWIN_IMAGE" "$dest/puredarwin-image.img" ||
            die "could not copy the PureDarwin image into $dest"
        log "build: PureDarwin image staged ($(du -h "$dest/puredarwin-image.img" | cut -f1))"
    fi

    if [ -n "$OPT_PUREDARWIN_DISK" ]; then
        [ -f "$OPT_PUREDARWIN_DISK" ] || die "--puredarwin-disk $OPT_PUREDARWIN_DISK does not exist"
        [ -n "$OPT_PUREDARWIN_CONF" ] ||
            die "--puredarwin-disk needs --puredarwin-conf (the MAC_CONF mk-puredarwin-disk.sh printed)"
        rm -f "$dest/puredarwin-image.img"
        cp --reflink=auto "$OPT_PUREDARWIN_DISK" "$dest/puredarwin.img" || die "could not copy the disk"
        cp "$OPT_PUREDARWIN_CONF" "$dest/puredarwin.conf" || die "could not copy the MAC_CONF"
        log "build: PureDarwin disk staged ($(du -h "$dest/puredarwin.img" | cut -f1))"
    fi
}

# The boot disk bakes the staged inputs into the guest filesystem, so it goes
# stale the moment they change: a build without a kit, then `--kit`, must not
# keep the disk that has no kit in it. Names, sizes and mtimes are the cache
# key -- this decides whether to rebuild, it does not prove anything.
inputs_fingerprint() {
    local dir
    dir=$(poc_inputs)
    [ -d "$dir" ] || {
        printf 'none'
        return 0
    }
    (cd "$dir" && find . -type f -printf '%P %s %T@\n' | LC_ALL=C sort | sha256sum | cut -d' ' -f1)
}

guest_image_id() {
    docker image inspect --format '{{.Id}}' "$POC_GUEST_TAG" 2>/dev/null
}

build_disk() {
    local base=$POC_WORKDIR/disks/base
    local stamp=$base/.guest-image-id
    local id key
    id=$(guest_image_id) || die "the guest image is missing; run ./poc build"
    # The guest image, the disk size and the staged inputs: everything the
    # assembly writes into the disk is in this key.
    key="$id $POC_DISK_MB $(inputs_fingerprint)"
    if [ -f "$stamp" ] && [ "$(cat "$stamp")" = "$key" ] &&
        [ -f "$base/Image" ] && [ -f "$base/initrd.img" ] && [ -f "$base/linux-root.ext4" ] &&
        [ -f "$base/kernel-release" ]; then
        log "build: the boot disk matches the guest image and its inputs; reusing it"
        return 0
    fi
    log "build: exporting the guest filesystem and assembling the boot disk (${POC_DISK_MB} MB)"
    docker create --name poc-export "$POC_GUEST_TAG" >/dev/null || die "docker create failed"
    docker export poc-export >"$POC_WORKDIR/images/guest-rootfs.tar" || {
        docker rm -f poc-export >/dev/null 2>&1
        die "docker export failed"
    }
    docker rm -f poc-export >/dev/null 2>&1 || true
    runner /opt/poc/assemble-disk.sh /work/images/guest-rootfs.tar /work/disks/base "$POC_DISK_MB" ||
        die "the boot disk did not assemble; the stamp was not written, so the next build retries"
    printf '%s\n' "$key" >"$stamp"
}

write_build_manifest() {
    local base=$POC_WORKDIR/disks/base
    local kernel=unknown
    [ -s "$base/kernel-release" ] && kernel=$(cat "$base/kernel-release")
    jq -n \
        --arg at "$(now_iso)" \
        --arg pin "$POC_XNULINUX_PIN" \
        --arg upstream "$POC_UPSTREAM_URL" \
        --arg base_image "$POC_BASE_IMAGE" \
        --arg runner_tag "$POC_RUNNER_TAG" \
        --arg runner_id "$(docker image inspect --format '{{.Id}}' "$POC_RUNNER_TAG")" \
        --arg guest_tag "$POC_GUEST_TAG" \
        --arg guest_id "$(guest_image_id)" \
        --arg guest_platform "$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$POC_GUEST_TAG")" \
        --arg runner_platform "$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$POC_RUNNER_TAG")" \
        --arg kernel "$kernel" \
        --arg image_sha "$(sha256_of "$base/Image")" \
        --arg initrd_sha "$(sha256_of "$base/initrd.img")" \
        --arg disk_sha "$(sha256_of "$base/linux-root.ext4")" \
        --argjson disk_mb "$POC_DISK_MB" \
        --argjson vm_mb "$POC_VM_MB" \
        --argjson kit "$([ -f "$(poc_inputs)/kit/kc-free.bin" ] && printf true || printf false)" \
        '{at:$at, upstream:{url:$upstream,pin:$pin},
          runner:{tag:$runner_tag,id:$runner_id,platform:$runner_platform},
          guest:{tag:$guest_tag,id:$guest_id,platform:$guest_platform,base_image:$base_image,kernel:$kernel},
          disks:{root_mb:$disk_mb,image_sha256:$image_sha,initrd_sha256:$initrd_sha,root_sha256:$disk_sha},
          memory:{guest_mb:$vm_mb}, inputs:{kernel_kit:$kit}}' >"$POC_WORKDIR/images/manifest.json"
    log "build: manifest at $POC_WORKDIR/images/manifest.json"
}

cmd_clean() {
    parse_common_args "$@"
    [ -d "$POC_WORKDIR" ] || {
        log "clean: nothing to remove"
        return 0
    }
    if have docker && docker image inspect "$POC_RUNNER_TAG" >/dev/null 2>&1; then
        docker run --rm -v "$POC_WORKDIR:/work" "$POC_RUNNER_TAG" \
            sh -c 'find /work -mindepth 1 -maxdepth 1 -exec rm -rf {} +'
    else
        warn "the runner image is gone; removing $POC_WORKDIR as this account (root-owned files may refuse)"
        rm -rf "${POC_WORKDIR:?}/"*
    fi
    log "clean: $POC_WORKDIR is empty"
}
