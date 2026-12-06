# The LG 2560x1080 ultrawide sometimes reaches the RTX card through an ITE
# HDMI box that replaces the monitor's EDID with its own (1920x1080 max) and
# carries at most ~165 MHz: 2560x1080 works at 50/55 Hz and goes black at
# 60 Hz (171.6 and 176 MHz tested), so 60/75 Hz needs the box out of the path.
# ultrawide-edid.bin is the box's EDID with 2560x1080@55 (CVT-RB2, 161 MHz) as
# the preferred mode and @50 as fallback. nvidia-drm ignores
# drm.edid_firmware, so this loads it through the debugfs override and
# re-probes the port; niri reconnects and picks it. The connector is found
# by the box's EDID ID because connector names shift with driver load order.
{ pkgs, ... }:
let
  apply = pkgs.writeShellApplication {
    name = "ultrawide-edid";
    runtimeInputs = [ pkgs.coreutils ];
    text = ''
      edid=${./ultrawide-edid.bin}
      for _ in $(seq 30); do
        for c in /sys/class/drm/card*-*; do
          # Bytes 8-11: manufacturer ITE (0x2685), product 0x6802.
          [ "$(od -An -tx1 -j8 -N4 "$c/edid" 2>/dev/null | tr -d ' \n')" = 26850268 ] || continue
          name=''${c##*/}
          card=''${name%%-*}
          conn=''${name#*-}
          if cmp -s "$c/edid" "$edid"; then echo "$name already overridden"; exit 0; fi
          dbg=/sys/kernel/debug/dri/$(basename "$(readlink -f "/sys/class/drm/$card/device")")/$conn
          cat "$edid" > "$dbg/edid_override"
          echo off > "$c/status"
          sleep 1
          echo detect > "$c/status"
          echo "EDID override loaded on $name"
          exit 0
        done
        sleep 1
      done
      echo "no ITE HDMI connector found; nothing to do"
    '';
  };
in
{
  systemd.services.ultrawide-edid = {
    description = "EDID override for the ultrawide behind the ITE HDMI box";
    wantedBy = [ "multi-user.target" ];
    after = [
      "systemd-modules-load.service"
      "sys-kernel-debug.mount"
    ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      ExecStart = "${apply}/bin/ultrawide-edid";
    };
  };
}
