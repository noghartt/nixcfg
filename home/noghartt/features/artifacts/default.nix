# Artifacts (docs/artifacts.md): the `artifacts` CLI, which runs the server
# (`artifacts serve`) and publishes to it. Phase 0 runs it by hand; the mellon
# service comes in Phase 3.
{ pkgs, ... }:
{
  home.packages = [ (pkgs.callPackage ./package.nix { }) ];
}
