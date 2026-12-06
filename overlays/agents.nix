# Agent harnesses that every host runs come from one nixpkgs, so all machines get the same
# version: Mellon's userspace locks nixos-unstable and the Macs lock nixpkgs-unstable, and the
# two drift apart (Pi was 1.4.0 on Mellon while the Macs had 1.5.0). The Macs already build
# from nixpkgs-darwin, so this only swaps the packages on hosts built from another nixpkgs.
nixpkgs-darwin: _: prev:
prev.lib.optionalAttrs (toString prev.path != nixpkgs-darwin.outPath) {
  inherit (nixpkgs-darwin.legacyPackages.${prev.stdenv.hostPlatform.system})
    opencode
    pi-coding-agent
    ;
}
