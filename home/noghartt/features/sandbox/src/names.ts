// Names and the metadata comment. exe.dev VM names are global DNS labels, so
// they stay within lowercase letters, digits and hyphens. A token scoped to
// the `sbx` tag can only ever give VMs that one tag (exe.dev refuses any other
// tag and the `tag` command), so everything else sbx knows about a VM (name,
// kind, keep, provisioning, template) lives in its comment.
import { randomBytes } from "node:crypto";
import { basename } from "node:path";

/** The only tag sbx's VMs carry: the API token is scoped to it. */
export const TAG = "sbx";
export const TEMPLATE_PREFIX = "sbx-tpl-";
/** Leaves room for the 7-character suffix inside a 63-byte DNS label, with margin. */
const MAX_NAME = 40;
/** exe.dev's limit on `comment`. */
export const MAX_COMMENT = 200;

/** A DNS-label-safe form of `input`: lowercase, [a-z0-9-], starting with a letter. */
export function sanitize(input: string, max = MAX_NAME): string {
  let s = input
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-0-9]+/, "")
    .slice(0, max)
    .replace(/-+$/, "");
  if (!s) s = "sbx";
  return s;
}

export function suffix(): string {
  return randomBytes(3).toString("hex");
}

/** The provider-side name for a sandbox: globally unique, recognisably ours. */
export function vmName(name: string, hex = suffix()): string {
  return `${sanitize(name)}-${hex}`;
}

/** Whether `vm` is the provider-side name `vmName` gives sandbox `name`. */
export function isVmNameOf(vm: string, name: string): boolean {
  return vm.length === name.length + 7 && vm.startsWith(`${name}-`) && /^[0-9a-f]{6}$/.test(vm.slice(-6));
}

export function templateVmName(kind: string, hex = suffix()): string {
  return `${TEMPLATE_PREFIX}${sanitize(kind, 24)}-${hex}`;
}

/** Random human name, for `create` without `--name`. */
export function randomName(): string {
  const words = ["amber", "brisk", "cedar", "dune", "ember", "fjord", "gale", "heron", "iris", "juniper", "kelp", "lumen"];
  return `${words[randomBytes(1)[0] % words.length]}-${suffix().slice(0, 4)}`;
}

/** Sandbox metadata kept on the provider, so every machine sees the same state. */
export interface Meta {
  /** Sandbox name (sanitized). */
  n?: string;
  /** Kind. */
  k?: string;
  /** A template VM. */
  t?: boolean;
  /** Still being set up; the reaper sweeps ones a failed run left behind. */
  p?: boolean;
  /** Exempt from the reaper (`sbx keep`). */
  keep?: boolean;
  /** Template fingerprint (setup + image). */
  h?: string;
  /** Last-used day, YYYY-MM-DD. */
  u?: string;
  /** Repository, `owner/repo` or a directory name. */
  r?: string;
  /** Branch. */
  b?: string;
  /** Commit the checkout was seeded at. */
  s?: string;
}

/** Version prefix of the comment format; any other comment decodes as no metadata. */
const META_VERSION = "sbx1";
const STRINGS = ["n", "k", "h", "u", "r", "b", "s"] as const;
const FLAGS = ["t", "p", "keep"] as const;
/** Field order in the comment; the droppable checkout fields go last. */
const ORDER = ["n", "k", "t", "p", "keep", "h", "u", "r", "b", "s"] as const;
/** exe.dev refuses comments holding HTML metacharacters. */
const FORBIDDEN = /[<>&"'`]/;

/**
 * Percent-encoding that leaves only [A-Za-z0-9._~-] and %XX, so a value never
 * holds the separators (`;`, `=`) or anything exe.dev refuses in a comment.
 */
function encodeValue(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function serialize(meta: Meta): string {
  const fields: string[] = [META_VERSION];
  for (const key of ORDER) {
    const value = meta[key];
    if (value === undefined || value === false || value === "") continue;
    fields.push(`${key}=${value === true ? "1" : encodeValue(value)}`);
  }
  return fields.join(";");
}

/**
 * `sbx1;n=fix-login;k=dev;u=2025-01-02;r=owner%2Frepo;b=main;s=<sha>`, at most
 * 200 bytes: the seed commit, then the branch, then the repository give way
 * first; the identity and state fields never do.
 */
export function encodeMeta(meta: Meta): string {
  const m: Meta = { ...meta };
  for (const drop of ["s", "b", "r"] as const) {
    if (Buffer.byteLength(serialize(m)) <= MAX_COMMENT) break;
    delete m[drop];
  }
  const text = serialize(m);
  if (Buffer.byteLength(text) > MAX_COMMENT) throw new Error("sandbox metadata exceeds the comment limit");
  if (FORBIDDEN.test(text)) throw new Error("sandbox metadata holds characters exe.dev refuses in a comment");
  return text;
}

/** The metadata in a comment; a missing, foreign or malformed comment holds none. */
export function decodeMeta(comment: string | undefined): Meta {
  if (!comment) return {};
  const [version, ...fields] = comment.split(";");
  if (version !== META_VERSION) return {};
  const meta: Meta = {};
  for (const field of fields) {
    const at = field.indexOf("=");
    if (at < 0) continue;
    const key = field.slice(0, at);
    const raw = field.slice(at + 1);
    if ((FLAGS as readonly string[]).includes(key)) {
      if (raw === "1") meta[key as (typeof FLAGS)[number]] = true;
    } else if ((STRINGS as readonly string[]).includes(key)) {
      try {
        meta[key as (typeof STRINGS)[number]] = decodeURIComponent(raw);
      } catch {
        // A malformed value is dropped, not the rest.
      }
    }
  }
  return meta;
}

/** Where a repository is checked out on the sandbox, relative to its home. */
export function workdir(repo: string): string {
  const dir = basename(repo.replace(/\/+$/, "").replace(/\.git$/, "")).replace(/[^A-Za-z0-9._-]/g, "-");
  return dir && !dir.startsWith(".") ? dir : "repo";
}
