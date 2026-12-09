{
  fetchFromGitHub,
  git,
  installShellFiles,
  lib,
  makeBinaryWrapper,
  rustPlatform,
  stdenv,
}:
rustPlatform.buildRustPackage (finalAttrs: {
  pname = "git-twig";
  version = "0.8.0";

  src = fetchFromGitHub {
    owner = "leostera";
    repo = "git-twig";
    tag = "v${finalAttrs.version}";
    hash = "sha256-S2TJ4WOH2Fd4efXzhbdoMWQI/RIN6xUfdUAr3PdBR/Y=";
  };

  # Upstream sends every partial clone to stock Git as soon as Git must write
  # one path (a dirty donor file, an eol=crlf file), even when that blob is
  # already local; blobless monobloco then never gets CoW worktrees. Only a
  # blob missing locally needs Git's batched fetch.
  patches = [ ./partial-clone-local-blobs.patch ];

  cargoHash = "sha256-6LmEPcjx3IPbExot3vJQOjePOwVI8tAuElstMJv/9eY=";
  cargoBuildFlags = [
    "--package"
    "git-twig"
  ];

  nativeBuildInputs = [
    installShellFiles
    makeBinaryWrapper
  ];
  nativeCheckInputs = [ git ];
  # The bench crate needs network fixtures; only the CLI's own suite runs.
  cargoTestFlags = [
    "--package"
    "git-twig"
  ];
  # These call macOS-only tools (`chmod +a`, resource forks) that the sandbox
  # PATH replaces with coreutils.
  checkFlags = map (t: "--skip=${t}") (
    [
      "adopt_compact::inherited_recovery_acl_is_refused_before_worktrees_move"
      "adopt_compact::odd_names_resource_forks_hardlinks_and_symlinks_survive"
      "adopt::inspection_and_preparation_preserve_existing_dirty_staged_worktrees"
      "adopt_compact::offline_compaction_preserves_target_metadata_and_dirty_staged_bytes"
      "staging_cleanup::inherited_acl_entries_match_git"
      # unlinkat's AT_NODELETEBUSY is macOS 26+; older builder kernels return
      # EINVAL, not EBUSY. At runtime compaction's probe refuses cleanly there.
      "compact::tests::closed_probe_files_are_retired_once_a_brief_opener_closes"
      "adopt_compact::an_open_original_is_not_retired_and_recovery_keeps_its_late_writes"
    ]
    # The Linux sandbox's seccomp filter refuses setgid mode bits (EPERM), and
    # it has no /bin/cat, which this test runs by absolute path.
    ++ lib.optionals stdenv.hostPlatform.isLinux [
      "destination_setgid_directories_match_git"
      "staging_cleanup::paths_too_long_for_staging_still_create_and_leave_no_scratch"
    ]
  );

  postInstall = ''
    installManPage crates/git-twig/man/git-twig.1
    # Harnesses link the bundled skill from here (cli/agents/skills.nix).
    mkdir -p $out/share/git-twig
    cp -r crates/git-twig/skills $out/share/git-twig/
    # Twig shells out to git; Git 2.40+ is required, so pin ours.
    wrapProgram $out/bin/git-twig --prefix PATH : ${lib.makeBinPath [ git ]}
  '';

  meta = {
    description = "Linked Git worktrees using native copy-on-write";
    homepage = "https://github.com/leostera/git-twig";
    license = lib.licenses.mit;
    mainProgram = "git-twig";
  };
})
