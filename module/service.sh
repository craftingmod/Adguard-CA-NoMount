#!/system/bin/sh
# Verify access after APEX activation; never flush other modules' rules.
MODDIR=${0%/*}
NOMOUNT=/data/adb/modules/nomount
TARGET=/apex/com.android.conscrypt/cacerts/0f4ed297.0
BACKING="$MODDIR/apex/com.android.conscrypt/cacerts/0f4ed297.0"
MAX_CHECKS=24
MAX_REPAIRS=3
INTERVAL=5
umask 077

eligible() {
    for marker in disable remove skip_mount; do
        [ ! -e "$MODDIR/$marker" ] && [ ! -e "$NOMOUNT/$marker" ] || return 1
    done
    [ ! -e /data/adb/nomount/disable ] || return 1
    [ -s "$BACKING" ] && [ ! -L "$BACKING" ] || return 1
    grep -q '^PREPARED:' "$MODDIR/logs/boot.log" || return 1
    grep -qx 'id=nomount' "$NOMOUNT/module.prop" || return 1
    grep -Eq '^metamodule=(true|1)$' "$NOMOUNT/module.prop"
}

apex_ready() {
    awk '$5 == "/apex/com.android.conscrypt" { found = 1 } END { exit !found }' "$1"
}

diagnostics() {
    echo "Diagnostics: $(date -u)"
    echo 'Namespace: self / init'
    readlink /proc/self/ns/mnt
    readlink /proc/1/ns/mnt
    grep conscrypt /proc/self/mountinfo /proc/1/mountinfo
    ls -ldZ /apex/com.android.conscrypt /apex/com.android.conscrypt/cacerts
    "$NOMOUNT/bin/nm" rule list
}

# A subshell releases the shared NoMount injection lock on every return path.
# Return 1 to wait, 2 for an unsuccessful repair, 3 if eligibility changed.
verify_or_repair() (
    exec 9> /data/adb/nomount/.inject.lock || return 1
    flock -n 9 || return 1
    eligible || return 3
    if cmp -s "$BACKING" "$TARGET"; then
        echo 'VERIFIED: system path matches prepared certificate; no repair needed'
        sha256sum "$BACKING" "$TARGET"
        return 0
    fi

    diagnostics
    echo "REPAIR: replacing only $TARGET"
    # An absent rule is also recoverable; still try adding after a delete error.
    "$NOMOUNT/bin/nm" rule del "$TARGET" || echo 'WARNING: rule deletion failed or rule was absent'
    "$NOMOUNT/bin/nm" rule add "$TARGET" "$BACKING" || return 2
    if cmp -s "$BACKING" "$TARGET"; then
        echo 'VERIFIED: system path matches prepared certificate after repair'
        sha256sum "$BACKING" "$TARGET"
        return 0
    fi
    echo 'WARNING: rule registered, but system path still does not match'
    return 2
)

if [ "${1:-}" = --verify-global ]; then
    apex_ready /proc/self/mountinfo || exit 1
    verify_or_repair
    exit "$?"
fi

mkdir -p "$MODDIR/logs" || exit 0
exec > "$MODDIR/logs/service.log" 2>&1
echo "AdGuard CA access verification: $(date -u)"
diagnostics
CHECK=0
REPAIRS=0
while [ "$CHECK" -lt "$MAX_CHECKS" ]; do
    eligible || { echo 'SKIPPED: module disabled or no prepared certificate'; exit 0; }
    CHECK=$((CHECK + 1))
    if [ "$(getprop sys.boot_completed)" = 1 ] && "$NOMOUNT/bin/nm" version; then
        RESULT=1
        if apex_ready /proc/self/mountinfo; then
            verify_or_repair
            RESULT=$?
        elif [ -x /data/adb/ksu/bin/busybox ] && apex_ready /proc/1/mountinfo; then
            # NoMount resolves the APEX directory in the caller's namespace.
            echo 'RETRY: using the KernelSU global namespace'
            ADGUARD_CA_SERVICE="$0" su -M -p -c \
                'ASH_STANDALONE=1 exec /data/adb/ksu/bin/busybox sh "$ADGUARD_CA_SERVICE" --verify-global'
            RESULT=$?
        fi
        case "$RESULT" in
            0) exit 0 ;;
            2) REPAIRS=$((REPAIRS + 1)) ;;
            3) echo 'SKIPPED: eligibility changed'; exit 0 ;;
        esac
        [ "$REPAIRS" -lt "$MAX_REPAIRS" ] || break
    fi
    echo "WAIT: check $CHECK/$MAX_CHECKS, failed repairs $REPAIRS/$MAX_REPAIRS"
    [ "$CHECK" -ge "$MAX_CHECKS" ] || sleep "$INTERVAL"
done
echo 'ERROR: system path verification did not succeed within retry limits'
diagnostics
exit 0
