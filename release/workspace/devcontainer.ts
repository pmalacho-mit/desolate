// The project's devcontainer, inside this workspace's VM (section 4.2, shape A).
//
//   node devcontainer.ts <workspace>      as the workspace's user, after init.ts
//
// The devcontainer CLI runs HERE, against the checkout's own devcontainer.json, with the
// VM's own dockerd. Whatever the spec asks for (privileged, mounts, a Dockerfile, features,
// compose, lifecycle commands) happens inside this VM, so there is no spec policy as v2
// had: the VM is the boundary, and nothing in a spec reaches the VM's shares, link or
// forwarded ports, which are decided outside it (P5).
//
// What desolate adds to the spec, through --override-config (which changes the JSON the
// CLI parses and nothing else: relative paths still resolve beside the project's own file;
// measured in v2 on this CLI version):
//   - /workspaces mounted at /workspaces, and the checkout's own path as the folder: a
//     domain clone borrows the mirror's objects and its worktrees name each other by
//     absolute path, so git works in the container only if paths are the VM's;
//   - the VM's network (--network=host), for a single-container spec: the container's
//     traffic takes the VM's one way out with nothing more to arrange, and a dev server
//     in it is a listener in the VM, which is what the host's forwarder publishes;
//   - the mirrors (read-only), the inbox (read-only), the outbox, desolate's own CLI and
//     status script, the editor's server (read-only), and the trust store that holds the
//     domain's CA.
// A compose spec gets the same, in its primary service (`service`), with two differences:
//   - its network stays its own: the services find each other by name. Instead svcnet.ts
//     runs in the primary service, and the VM's wsd mirrors each of its listeners, and each
//     `forwardPorts` entry written `service:port`, onto the VM's loopback (bridge.ts). The
//     host then forwards them like a single container's; what a service publishes
//     (`ports:`) is docker's own listener in the VM and needs nothing;
//   - the VM's /workspaces is mounted over whatever the project's compose file mounts at
//     /workspaces (compose merges a service's volumes by target), and the folder is the
//     checkout's own path: the domain's worktrees name their .git by the VM's absolute
//     path, so git works in the service only on the VM's paths. A project mount elsewhere
//     (`..:/src`) is kept beside it. The other services get nothing of desolate's.
//
// The environment is the first checkout that has a spec (section 4.5, way 1). It is not
// frozen and its features are not pinned to digests yet.
//
// This never fails the workspace. With no spec, or a spec that does not come up, the
// workspace is the VM itself, and /run/desolate/devcontainer.json says which and why.
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { readJson, writeJson } from "../shared/json.ts";
import { parse as parseJsonc } from "../shared/jsonc.ts";
import { over, PORTS } from "../shared/limits.ts";
import { devHostname } from "../shared/names.ts";
import type { WorkspacePlan } from "../shared/plan.ts";
import { run, sleep } from "../shared/run.ts";
import type { RunResult } from "../shared/run.ts";
import { printable } from "../shared/text.ts";
import { urlRules } from "./git-urls.ts";
import { END_TO_END, holdWindow } from "./net/egress.ts";
import { requester, saying } from "../shared/step.ts";
// In-source tests (suede.nests: `npm run test:nests`). Types only: erased when node runs this.
import type {
  Expect,
  Invoke,
  Repeat,
  Table,
  TempDir,
} from "../../suede.nests/dsl.import.meta.vitest.ts";
import type { specWithSettingsOf, upRecorded } from "../.harness/workspace-files.ts";

export const STATE = "/run/desolate/devcontainer.json";
export type State =
  | { state: "none"; why: string }
  | { state: "failed"; why: string; config: string }
  | {
      state: "up";
      containerId: string;
      remoteUser: string;
      folder: string;
      config: string;
      override: string;
      checkout: string;
      hostNetwork: boolean;
      glibc: boolean;
      compose: boolean;
      extensions: string[];
      /** customizations.vscode.settings (settingsOf), for the editor's Machine settings */
      settings?: Record<string, unknown>;
      image: string;
      note?: string;
      /** compose: svcnet.ts's socket in the primary service, when it answers (bridge.ts) */
      bridge?: string;
      /** compose: `forwardPorts` entries naming another service, for bridge.ts */
      forwards?: { port: number; host: string }[];
    };

/** svcnet.ts's socket: in /run/desolate, which the primary service shares with the VM. */
export const SVCNET = "/run/desolate/svcnet.sock";

export const locate = (dir: string): string | undefined => {
  const nested = path.join(dir, ".devcontainer", "devcontainer.json");
  const flat = path.join(dir, ".devcontainer.json");
  return fs.existsSync(nested) ? nested : fs.existsSync(flat) ? flat : undefined;
};

declare namespace locate {
  /** the two places the spec may be, the folder's first; nowhere else */
  export type Nested = Expect<
    Invoke<
      typeof locate,
      [dir: TempDir<{ ".devcontainer/devcontainer.json": "{}\n"; ".devcontainer.json": "{}\n" }>]
    >,
    "endsWith",
    "/.devcontainer/devcontainer.json"
  >;
  export type Flat = Expect<
    Invoke<typeof locate, [dir: TempDir<{ ".devcontainer.json": "{}\n" }>]>,
    "endsWith",
    "/.devcontainer.json"
  >;
  /** a spec in a subfolder of .devcontainer (one of several configurations) is not looked for:
   *  the workspace is then the VM itself */
  export type None = Expect<
    Invoke<
      typeof locate,
      [
        dir: TempDir<{
          ".devcontainer/python/devcontainer.json": "{}\n";
          "devcontainer.json": "{}\n";
        }>,
      ]
    >,
    "=",
    undefined
  >;
}

/** The most of a project's editor settings the state holds, in bytes of JSON. They are
 *  repository content, kept in the devcontainer's state, and that file is read whole by
 *  everything that asks about the devcontainer: the workspace's daemon every few seconds, its
 *  port bridge every second, the editor's start. 64 KiB is many times a settings file a
 *  person wrote (VS Code's own defaults, all of them, are about that), and little to read
 *  that often. */
const SETTINGS_BYTES = 64 * 1024;

/** customizations.vscode.settings as the spec has them: an object, or nothing. */
const settingsIn = (spec: Record<string, unknown>): Record<string, unknown> | undefined => {
  const vscode = (spec.customizations as { vscode?: { settings?: unknown } } | undefined)?.vscode;
  const settings = vscode?.settings;
  return typeof settings !== "object" || settings === null || Array.isArray(settings)
    ? undefined
    : (settings as Record<string, unknown>);
};
const settingsBytes = (settings: Record<string, unknown>) =>
  Buffer.byteLength(JSON.stringify(settings));

/** customizations.vscode.settings: the project's own editor settings, which the editor's
 *  Machine settings take (editor-settings.ts), as VS Code's Dev Containers does. An object of
 *  at most SETTINGS_BYTES as JSON, or nothing (`settingsLeftOut` then says so). */
export const settingsOf = (spec: Record<string, unknown>): Record<string, unknown> | undefined => {
  const settings = settingsIn(spec);
  return settings && settingsBytes(settings) <= SETTINGS_BYTES ? settings : undefined;
};

/** What the devcontainer's note says of settings that were too large to take, or null. */
export const settingsLeftOut = (spec: Record<string, unknown>): string | null => {
  const settings = settingsIn(spec);
  return settings && settingsBytes(settings) > SETTINGS_BYTES
    ? `${over("its customizations.vscode.settings", SETTINGS_BYTES, settingsBytes(settings), "bytes", "desolate gives the editor")}, so the editor has none of them`
    : null;
};

declare namespace settingsOf {
  export type Given = Expect<
    Invoke<
      typeof settingsOf,
      [spec: { customizations: { vscode: { settings: { "files.autoSave": "afterDelay" } } } }]
    >,
    "=",
    { "files.autoSave": "afterDelay" }
  >;
  export type None = Expect<
    Invoke<typeof settingsOf, [spec: { customizations: { vscode: { settings: ["no"] } } }]>,
    "=",
    undefined
  >;
}

declare namespace settingsLeftOut {
  /** settings that are taken, and a spec with none: nothing to say */
  export type Taken = Table<
    typeof settingsLeftOut,
    [
      [
        args: [spec: { customizations: { vscode: { settings: { "files.autoSave": "off" } } } }],
        expected: null,
      ],
      [args: [spec: { image: "node:22" }], expected: null],
    ]
  >;
  /** settings over the bound are not taken, and the note says so, with both sizes */
  export type TooLarge = Expect<
    Invoke<typeof settingsLeftOut, [spec: Invoke<typeof specWithSettingsOf, [bytes: 200000]>]>,
    "=",
    "its customizations.vscode.settings is 195 KiB, over the 64 KiB desolate gives the editor, so the editor has none of them"
  >;
}

const EXTENSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*\.[A-Za-z0-9][A-Za-z0-9._-]*(@[A-Za-z0-9._-]+)?$/;
/** customizations.vscode.extensions (and any other editor's namespace), valid ids only. */
export const extensionsOf = (spec: Record<string, unknown>): string[] => {
  const ids = new Set<string>();
  const customizations = spec.customizations;
  if (typeof customizations === "object" && customizations !== null)
    for (const namespace of Object.values(customizations as Record<string, unknown>)) {
      const list = (namespace as { extensions?: unknown } | null)?.extensions;
      for (const id of Array.isArray(list) ? list : [])
        if (typeof id === "string" && EXTENSION_ID.test(id)) ids.add(id);
    }
  return [...ids];
};

declare namespace extensionsOf {
  /** the editor's extensions, from every editor's namespace, each once */
  export type Lists = Table<
    typeof extensionsOf,
    [
      [
        args: [
          spec: {
            customizations: {
              vscode: { extensions: ["dbaeumer.vscode-eslint", "esbenp.prettier-vscode@10.1.0"] };
            };
          },
        ],
        expected: ["dbaeumer.vscode-eslint", "esbenp.prettier-vscode@10.1.0"],
      ],
      [
        args: [
          spec: {
            customizations: {
              vscode: { extensions: ["ms-python.python"] };
              codespaces: { extensions: ["ms-python.python", "golang.go"] };
            };
          },
        ],
        expected: ["ms-python.python", "golang.go"],
      ],
      [args: [spec: { image: "node:22" }], expected: []],
      [
        args: [
          spec: { customizations: { vscode: { extensions: "ms-python.python" }; jetbrains: null } },
        ],
        expected: [],
      ],
    ]
  >;
  /** the spec is the project's, and the ids go to the editor's installer: only
   *  `publisher.name[@version]`, never a path, a flag or a second word */
  export type Refuses = Table<
    typeof extensionsOf,
    [
      [
        args: [
          spec: {
            customizations: {
              vscode: {
                extensions: [
                  "eslint",
                  "-x.y",
                  "../x.y",
                  "/tmp/x.vsix",
                  "a.b c",
                  "a.b@",
                  "a.b;id",
                  42,
                ];
              };
            };
          },
        ],
        expected: [],
      ],
    ]
  >;
}

const ENV_CA = "/desolate/ca/ca-certificates.crt";
/** Where package managers keep their downloads, in the domain's cache (section 4.7, C4):
 *  what one workspace of a domain fetched, the next finds. Only download caches, never where
 *  a tool installs itself (CARGO_HOME, GOPATH's bin): those belong to the image. */
export const CACHE_ENV: Record<string, string> = {
  npm_config_cache: "/desolate/cache/npm",
  npm_config_store_dir: "/desolate/cache/pnpm",
  YARN_CACHE_FOLDER: "/desolate/cache/yarn",
  PIP_CACHE_DIR: "/desolate/cache/pip",
  UV_CACHE_DIR: "/desolate/cache/uv",
  GOMODCACHE: "/desolate/cache/go-mod",
};
/** A spec's run arguments less the ones that choose a network, in each spelling docker reads:
 *  `--network=x` and `--net=x`, and `--network x` and `--net x`, whose value is the next
 *  word. Kept, that word was read by docker run as the image (`--network bridge` left
 *  `bridge`). */
const withoutNetwork = (args: unknown[]): unknown[] => {
  const kept: unknown[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (typeof arg === "string" && /^--net(work)?$/.test(arg)) i++;
    else if (typeof arg !== "string" || !/^--net(work)?=/.test(arg)) kept.push(arg);
  }
  return kept;
};

declare namespace withoutNetwork {
  /** both spellings of both names go, a two-word one with its value */
  export type Network = Table<
    typeof withoutNetwork,
    [
      [args: [args: ["--network", "bridge", "--privileged"]], expected: ["--privileged"]],
      [args: [args: ["--net", "none", "--cap-add=SYS_PTRACE"]], expected: ["--cap-add=SYS_PTRACE"]],
      [args: [args: ["--network=bridge", "--net=container:db"]], expected: []],
      /** at the end, with no value after it; and before a flag, which docker reads as its value */
      [args: [args: ["--privileged", "--network"]], expected: ["--privileged"]],
      [args: [args: ["--net", "--privileged", "--init"]], expected: ["--init"]],
    ]
  >;
  /** controls: flags that only start alike, and words that are not flags, are the project's */
  export type Keeps = Table<
    typeof withoutNetwork,
    [
      [
        args: [args: ["--network-alias", "api", "--netns-x", "-e", "NETWORK=bridge", 42]],
        expected: ["--network-alias", "api", "--netns-x", "-e", "NETWORK=bridge", 42],
      ],
      [args: [args: []], expected: []],
    ]
  >;
}

/** The spec desolate hands the CLI: the project's, plus what the header lists. */
export const overrideOf = (
  spec: Record<string, unknown>,
  checkout: string,
  home: string,
  who: { domain: string; workspace: string; devHostname?: string } = {
    domain: "",
    workspace: "",
  },
): Record<string, unknown> => {
  const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
  const env = (value: unknown): Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const compose = spec.dockerComposeFile !== undefined;
  // For compose, the CLI writes each mount into its override file as `source:target` and
  // drops every other option, `readonly` among them (read in CLI 0.88.0), so the mode rides
  // in the target, which it copies as it is: `source:target:ro` is compose's own syntax.
  const bind = (source: string, target: string, readonly = false) =>
    compose
      ? `source=${source},target=${target}${readonly ? ":ro" : ""},type=bind`
      : `source=${source},target=${target},type=bind${readonly ? ",readonly" : ""}`;
  const ours = [
    bind("/desolate/mirrors", "/desolate/mirrors", true),
    bind("/desolate/inbox", "/desolate/inbox", true),
    bind("/desolate/outbox", "/desolate/outbox"),
    bind("/desolate/release", "/desolate/release", true),
    bind("/run/desolate", "/run/desolate"),
    bind("/opt/desolate/editor", "/opt/desolate/editor", true),
    bind(`${home}/.desolate-editor`, "/desolate/editor-data"),
    bind("/etc/ssl/certs", "/desolate/ca", true),
    bind("/usr/local/bin/node", "/desolate/bin/node", true),
    // Each runs the release's script of its own name, through one file that never changes:
    // a bind of a single file from the release share goes stale when an upgrade replaces
    // that file (workspace/entry says how).
    ...[
      "/usr/local/bin/desolate",
      "/usr/local/bin/git-remote-desolate-offer",
      "/usr/local/bin/git-remote-desolate-mirror",
      "/desolate/status",
    ].map((target) => bind("/desolate/release/workspace/entry", target, true)),
    bind("/desolate/cache", "/desolate/cache"),
    // The VM's own disk, at the same path (start.sh): binds for docker-outside-of-docker.
    bind("/desolate/scratch", "/desolate/scratch"),
  ];
  const containerEnv = {
    // git in the container: the mirror and the checkouts are owned by the VM's user, which
    // may not be the container's.
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "safe.directory",
    GIT_CONFIG_VALUE_0: "*",
    // The domain's CA (for its secrets' hosts) is in the VM's bundle; tools that take
    // their roots from the environment are pointed at it.
    SSL_CERT_FILE: ENV_CA,
    NODE_EXTRA_CA_CERTS: ENV_CA,
    REQUESTS_CA_BUNDLE: ENV_CA,
    CURL_CA_BUNDLE: ENV_CA,
    GIT_SSL_CAINFO: ENV_CA,
    DESOLATE_WORKSPACE: "1",
    // Which workspace this is, for `desolate offer` and the rest inside the container (the
    // VM's ~/.desolate/workspace.json is not in the container's home).
    DESOLATE_DOMAIN: who.domain,
    DESOLATE_WORKSPACE_NAME: who.workspace,
    // Its dev name, which the host routes here with every name under it: what a desolate
    // stack run in this workspace takes as its DESOLATE_HOSTNAME_SUFFIX (shared/names.ts).
    ...(who.devHostname ? { DESOLATE_DEV_HOSTNAME: who.devHostname } : {}),
    // The domain's package caches (C4), where the container can see them.
    ...CACHE_ENV,
    ...env(spec.containerEnv),
  };
  if (compose)
    return {
      ...spec,
      workspaceFolder: checkout,
      mounts: [...list(spec.mounts), ...ours, bind("/workspaces", "/workspaces")],
      containerEnv,
    };
  return {
    ...spec,
    workspaceMount: bind("/workspaces", "/workspaces"),
    workspaceFolder: checkout,
    mounts: [...list(spec.mounts), ...ours],
    runArgs: [...withoutNetwork(list(spec.runArgs)), "--network=host"],
    containerEnv,
  };
};

declare namespace overrideOf {
  /** a single-container spec: the project's, with the VM's paths, the VM's network, and
   *  desolate's shares, tools and environment added
   *  @incident 2026-11-16-status-bind */
  export type SingleContainer = Expect<
    Invoke<
      typeof overrideOf,
      [
        spec: { image: "node:22" },
        checkout: "/workspaces/acme/app",
        home: "/home/acme",
        who: { domain: "acme"; workspace: "w1"; devHostname: "acme-w1-0a1b2c.localhost" },
      ]
    >,
    "=",
    {
      image: "node:22";
      workspaceMount: "source=/workspaces,target=/workspaces,type=bind";
      workspaceFolder: "/workspaces/acme/app";
      mounts: [
        "source=/desolate/mirrors,target=/desolate/mirrors,type=bind,readonly",
        "source=/desolate/inbox,target=/desolate/inbox,type=bind,readonly",
        "source=/desolate/outbox,target=/desolate/outbox,type=bind",
        "source=/desolate/release,target=/desolate/release,type=bind,readonly",
        "source=/run/desolate,target=/run/desolate,type=bind",
        "source=/opt/desolate/editor,target=/opt/desolate/editor,type=bind,readonly",
        "source=/home/acme/.desolate-editor,target=/desolate/editor-data,type=bind",
        "source=/etc/ssl/certs,target=/desolate/ca,type=bind,readonly",
        "source=/usr/local/bin/node,target=/desolate/bin/node,type=bind,readonly",
        "source=/desolate/release/workspace/entry,target=/usr/local/bin/desolate,type=bind,readonly",
        "source=/desolate/release/workspace/entry,target=/usr/local/bin/git-remote-desolate-offer,type=bind,readonly",
        "source=/desolate/release/workspace/entry,target=/usr/local/bin/git-remote-desolate-mirror,type=bind,readonly",
        "source=/desolate/release/workspace/entry,target=/desolate/status,type=bind,readonly",
        "source=/desolate/cache,target=/desolate/cache,type=bind",
        "source=/desolate/scratch,target=/desolate/scratch,type=bind",
      ];
      runArgs: ["--network=host"];
      containerEnv: {
        GIT_CONFIG_COUNT: "1";
        GIT_CONFIG_KEY_0: "safe.directory";
        GIT_CONFIG_VALUE_0: "*";
        SSL_CERT_FILE: "/desolate/ca/ca-certificates.crt";
        NODE_EXTRA_CA_CERTS: "/desolate/ca/ca-certificates.crt";
        REQUESTS_CA_BUNDLE: "/desolate/ca/ca-certificates.crt";
        CURL_CA_BUNDLE: "/desolate/ca/ca-certificates.crt";
        GIT_SSL_CAINFO: "/desolate/ca/ca-certificates.crt";
        DESOLATE_WORKSPACE: "1";
        DESOLATE_DOMAIN: "acme";
        DESOLATE_WORKSPACE_NAME: "w1";
        DESOLATE_DEV_HOSTNAME: "acme-w1-0a1b2c.localhost";
        npm_config_cache: "/desolate/cache/npm";
        npm_config_store_dir: "/desolate/cache/pnpm";
        YARN_CACHE_FOLDER: "/desolate/cache/yarn";
        PIP_CACHE_DIR: "/desolate/cache/pip";
        UV_CACHE_DIR: "/desolate/cache/uv";
        GOMODCACHE: "/desolate/cache/go-mod";
      };
    }
  >;

  /** the project's own run arguments are kept, except the ones that choose a network: the
   *  container is on the VM's, the only way out the VM has */
  export type NetworkIsTheVms = Expect<
    Invoke<
      typeof overrideOf,
      [
        spec: {
          image: "node:22";
          runArgs: [
            "--privileged",
            "--network=bridge",
            "--net=none",
            "--cap-add=SYS_PTRACE",
            "--network",
          ];
        },
        checkout: "/workspaces/acme/app",
        home: "/home/acme",
      ]
    >,
    "matches",
    { runArgs: ["--privileged", "--cap-add=SYS_PTRACE", "--network=host"] }
  >;
  /** a network named as two words goes with its value: docker run would read a value left
   *  behind as the image */
  export type NetworkAsTwoWords = Expect<
    Invoke<
      typeof overrideOf,
      [
        spec: { image: "node:22"; runArgs: ["--network", "bridge", "--privileged"] },
        checkout: "/workspaces/acme/app",
        home: "/home/acme",
      ]
    >,
    "matches",
    { runArgs: ["--privileged", "--network=host"] }
  >;

  /** where the project and desolate both say something: the workspace's folder and mount are
   *  the VM's (git works only on its paths), and the project's environment wins over
   *  desolate's defaults, which are only defaults */
  export type ProjectAndDesolate = Expect<
    Invoke<
      typeof overrideOf,
      [
        spec: {
          image: "node:22";
          workspaceMount: "source=${localWorkspaceFolder},target=/src,type=bind";
          workspaceFolder: "/src";
          containerEnv: { NODE_ENV: "development"; SSL_CERT_FILE: "/etc/ssl/project.pem" };
        },
        checkout: "/workspaces/acme/app",
        home: "/home/acme",
      ]
    >,
    "matches",
    {
      workspaceMount: "source=/workspaces,target=/workspaces,type=bind";
      workspaceFolder: "/workspaces/acme/app";
      containerEnv: {
        NODE_ENV: "development";
        SSL_CERT_FILE: "/etc/ssl/project.pem";
        NODE_EXTRA_CA_CERTS: "/desolate/ca/ca-certificates.crt";
        DESOLATE_WORKSPACE: "1";
      };
    }
  >;

  /** a compose spec: the same shares in its primary service, read-only written in the target
   *  (the CLI drops every other option), the project's own mounts first and /workspaces last,
   *  so it is mounted over whatever the compose file puts there. Its network stays its own.
   *  @incident 2026-11-16-status-bind */
  export type Compose = Expect<
    Invoke<
      typeof overrideOf,
      [
        spec: {
          dockerComposeFile: "compose.yml";
          service: "app";
          mounts: ["source=..,target=/src,type=bind"];
        },
        checkout: "/workspaces/acme/app",
        home: "/home/acme",
        who: { domain: "acme"; workspace: "w1" },
      ]
    >,
    "=",
    {
      dockerComposeFile: "compose.yml";
      service: "app";
      workspaceFolder: "/workspaces/acme/app";
      mounts: [
        "source=..,target=/src,type=bind",
        "source=/desolate/mirrors,target=/desolate/mirrors:ro,type=bind",
        "source=/desolate/inbox,target=/desolate/inbox:ro,type=bind",
        "source=/desolate/outbox,target=/desolate/outbox,type=bind",
        "source=/desolate/release,target=/desolate/release:ro,type=bind",
        "source=/run/desolate,target=/run/desolate,type=bind",
        "source=/opt/desolate/editor,target=/opt/desolate/editor:ro,type=bind",
        "source=/home/acme/.desolate-editor,target=/desolate/editor-data,type=bind",
        "source=/etc/ssl/certs,target=/desolate/ca:ro,type=bind",
        "source=/usr/local/bin/node,target=/desolate/bin/node:ro,type=bind",
        "source=/desolate/release/workspace/entry,target=/usr/local/bin/desolate:ro,type=bind",
        "source=/desolate/release/workspace/entry,target=/usr/local/bin/git-remote-desolate-offer:ro,type=bind",
        "source=/desolate/release/workspace/entry,target=/usr/local/bin/git-remote-desolate-mirror:ro,type=bind",
        "source=/desolate/release/workspace/entry,target=/desolate/status:ro,type=bind",
        "source=/desolate/cache,target=/desolate/cache,type=bind",
        "source=/desolate/scratch,target=/desolate/scratch,type=bind",
        "source=/workspaces,target=/workspaces,type=bind",
      ];
      containerEnv: {
        GIT_CONFIG_COUNT: "1";
        GIT_CONFIG_KEY_0: "safe.directory";
        GIT_CONFIG_VALUE_0: "*";
        SSL_CERT_FILE: "/desolate/ca/ca-certificates.crt";
        NODE_EXTRA_CA_CERTS: "/desolate/ca/ca-certificates.crt";
        REQUESTS_CA_BUNDLE: "/desolate/ca/ca-certificates.crt";
        CURL_CA_BUNDLE: "/desolate/ca/ca-certificates.crt";
        GIT_SSL_CAINFO: "/desolate/ca/ca-certificates.crt";
        DESOLATE_WORKSPACE: "1";
        DESOLATE_DOMAIN: "acme";
        DESOLATE_WORKSPACE_NAME: "w1";
        npm_config_cache: "/desolate/cache/npm";
        npm_config_store_dir: "/desolate/cache/pnpm";
        YARN_CACHE_FOLDER: "/desolate/cache/yarn";
        PIP_CACHE_DIR: "/desolate/cache/pip";
        UV_CACHE_DIR: "/desolate/cache/uv";
        GOMODCACHE: "/desolate/cache/go-mod";
      };
    }
  >;
}

/** One `forwardPorts` entry, read: another compose service's port to carry (`forward`), an
 *  entry that cannot be carried, with why (`leftOut`), or one that needs nothing (null: a
 *  bare number, or the primary service's own name, whose every listener is mirrored
 *  already). `taken`: the ports earlier entries have, by service. */
const forwardOf = (
  entry: unknown,
  service: unknown,
  taken: ReadonlyMap<number, string>,
): { forward: { port: number; host: string } } | { leftOut: string } | null => {
  if (typeof entry !== "string" || /^\d+$/.test(entry)) return null;
  // The name becomes a host to connect to inside the service's network: one DNS label's
  // worth of plain characters, and nothing else.
  const match = /^([A-Za-z0-9][A-Za-z0-9._-]{0,62}):(\d{1,5})$/.exec(entry);
  const shown = `"${printable(entry, 80)}"`;
  if (!match) return { leftOut: `${shown} (not a service's name and a port)` };
  const [host, port] = [match[1]!, Number(match[2])];
  if (host === service || host === "localhost" || host === "127.0.0.1") return null;
  if (port > PORTS.max) return { leftOut: `${shown} (${port} is not a port)` };
  // The number becomes a listener in the VM, which runs as the workspace's user.
  if (port < PORTS.min)
    return { leftOut: `${shown} (below ${PORTS.min}: use a port from ${PORTS.min} up)` };
  const first = taken.get(port);
  if (first !== undefined)
    return first === host ? null : { leftOut: `${shown} (${port} is ${first}'s here)` };
  return { forward: { port, host } };
};

const forwardsRead = (spec: Record<string, unknown>) => {
  const taken = new Map<number, string>();
  const leftOut: string[] = [];
  for (const entry of Array.isArray(spec.forwardPorts) ? spec.forwardPorts : []) {
    const read = forwardOf(entry, spec.service, taken);
    if (read && "forward" in read) taken.set(read.forward.port, read.forward.host);
    else if (read) leftOut.push(read.leftOut);
  }
  return { forwards: [...taken].map(([port, host]) => ({ port, host })), leftOut };
};

/** `forwardPorts` entries that name another compose service (`db:5432`): what bridge.ts
 *  carries there. A bare number, or the primary service's own name, needs nothing: every
 *  listener of the primary service is mirrored already. */
export const forwardsOf = (spec: Record<string, unknown>): { port: number; host: string }[] =>
  forwardsRead(spec).forwards;

/** The `forwardPorts` entries that are not carried, each with why, for the devcontainer's
 *  note: every one of them, since the person wrote each expecting a port. */
export const forwardsLeftOut = (spec: Record<string, unknown>): string[] =>
  forwardsRead(spec).leftOut;

declare namespace forwardsOf {
  /** `service:port` entries for the other services; a bare number, or the primary service's
   *  own name, is mirrored already */
  export type OtherServices = Table<
    typeof forwardsOf,
    [
      [
        args: [spec: { service: "app"; forwardPorts: [3000, "db:5432", "app:8080", "cache:6379"] }],
        expected: [{ port: 5432; host: "db" }, { port: 6379; host: "cache" }],
      ],
      [args: [spec: { service: "app" }], expected: []],
      /** one number, one listener in the VM: the first entry for a port has it */
      [
        args: [spec: { service: "app"; forwardPorts: ["db:5432", "replica:5432"] }],
        expected: [{ port: 5432; host: "db" }],
      ],
    ]
  >;
  /** the name becomes a host to connect to inside the service's network, and the number a
   *  listener in the VM: loopback names, privileged or impossible ports, and anything that is
   *  not one name and one number are left out */
  export type Refuses = Table<
    typeof forwardsOf,
    [
      [
        args: [
          spec: {
            service: "app";
            forwardPorts: [
              "localhost:9000",
              "127.0.0.1:9001",
              "db:80",
              "db:70000",
              "-db:5432",
              "db;id:5432",
              "db:5432:1",
              "db: 5432",
              "user@db:5432",
            ];
          },
        ],
        expected: [],
      ],
    ]
  >;
}

declare namespace forwardsLeftOut {
  /** nothing to say of entries that are carried, or that need nothing */
  export type None = Expect<
    Invoke<
      typeof forwardsLeftOut,
      [
        spec: {
          service: "app";
          forwardPorts: [3000, "3001", "db:5432", "app:80", "localhost:9000"];
        },
      ]
    >,
    "=",
    []
  >;
  /** each entry that gets no port is named, with why: a privileged port, a number that is no
   *  port, a second service on a number already given, and text that is not `service:port`
   *  (shown as text, and no longer than a name is) */
  export type Named = Expect<
    Invoke<
      typeof forwardsLeftOut,
      [
        spec: {
          service: "app";
          forwardPorts: ["db:5432", "web:80", "db:70000", "replica:5432", "db;id:5432", "db:5432"];
        },
      ]
    >,
    "=",
    [
      '"web:80" (below 1024: use a port from 1024 up)',
      '"db:70000" (70000 is not a port)',
      '"replica:5432" (5432 is db\'s here)',
      '"db;id:5432" (not a service\'s name and a port)',
    ]
  >;
}

/** svcnet.ts in the primary service, as the VM's user, with the editor's node (a glibc
 *  program, as the editor's server is). Kept if one already answers. */
const startSvcnet = async (id: string): Promise<boolean> => {
  const answers = () =>
    new Promise<boolean>((resolve) => {
      const conn = net.connect(SVCNET);
      conn.setTimeout(1000, () => conn.destroy());
      conn.on("connect", () => conn.write("L\n"));
      conn.on("data", () => resolve(true));
      conn.on("error", () => resolve(false));
      conn.on("close", () => resolve(false));
    });
  if (await answers()) return true;
  const started = await run("docker", [
    "exec",
    "-d",
    "-u",
    `${process.getuid!()}:${process.getgid!()}`,
    id,
    "/opt/desolate/editor/node",
    "--disable-warning=ExperimentalWarning",
    "/desolate/release/workspace/svcnet.ts",
    SVCNET,
  ]);
  if (started.code !== 0) return false;
  for (let i = 0; i < 50; i++) {
    if (await answers()) return true;
    await sleep(100);
  }
  return false;
};

/** How long the VM's docker daemon gets to answer, once asked: it starts in a second or two
 *  (measured on the M1), and 90 seconds is what it has always been given. Counted by the
 *  clock: it was once counted in sleeps between probes that may each take 20 seconds. */
const DOCKER_WAIT_MS = 90_000;

/** How long `devcontainer up` may say nothing before it is taken as stuck: not how long it
 *  may take (docs/v3/limits.md, R4). A first image on a slow link, or a long build, runs for
 *  as long as docker and the build keep reporting, and the host's person sees that it is
 *  running. An hour is what the whole of it was once given, so nothing that came up before
 *  is stopped now: a project command that is silent that long (postCreateCommand) is rare,
 *  and one stuck on a prompt is the usual reason for silence. */
const UP_QUIET_MS = 3_600_000;

type UpResult = {
  outcome?: string;
  containerId?: string;
  remoteUser?: string;
  remoteWorkspaceFolder?: string;
  message?: string;
  description?: string;
};

/** The CLI's result: the last line of its stdout, as JSON; {} when there is none. */
const resultOf = (stdout: string): UpResult => {
  try {
    return JSON.parse(stdout.trim().split("\n").pop() ?? "{}");
  } catch {
    return {};
  }
};

/** `devcontainer up` inside the window `hold` gives (net/egress.ts), in which the VM's
 *  connections go end to end to a host whose secrets are all header-confined (proxy.ts,
 *  routeOf): a build trusts no CA of the domain's (docker-outside-of-docker's feature failed
 *  "SSL certificate problem" on github.com, a secret's host). Inside it run all of `up` but
 *  the project's later commands: initializeCommand (on the VM: `up` runs it whatever
 *  --skip-post-create says), each image's pull and build (features, Dockerfile steps; for
 *  compose, every service's), and the container's start, compose's services and their
 *  entrypoints with it. A connection opened then stays end to end until it ends. (Only `up`
 *  takes --override-config, and it builds the features image again whatever `devcontainer
 *  build` left, so a window around a build alone would not cover it.) onCreateCommand to
 *  postAttachCommand run once the window has closed, however `up` ended. The result is up's,
 *  the commands' outcome over it. */
export const upThenCommands = async (
  cli: (verb: "up" | "run-user-commands", more: string[]) => Promise<RunResult>,
  hold: () => Promise<{ destroy: () => void } | null>,
  more: string[],
): Promise<{ code: number; log: string; result: UpResult }> => {
  const window = await hold();
  const unheld = window
    ? ""
    : "the build window could not be held: builds reach secrets' hosts through the proxy\n";
  const made = await cli("up", [...more, "--skip-post-create"]).finally(() => window?.destroy());
  const built = resultOf(made.stdout);
  if (made.code !== 0 || built.outcome !== "success" || !built.containerId)
    return { code: made.code, log: `${unheld}${made.stderr}\n${made.stdout}`, result: built };
  const commands = await cli("run-user-commands", ["--container-id", built.containerId]);
  return {
    code: commands.code,
    log: `${unheld}${made.stderr}\n${made.stdout}\n${commands.stderr}\n${commands.stdout}`,
    result: { ...built, ...resultOf(commands.stdout) },
  };
};

declare namespace upThenCommands {
  /** the image is built with the window held, and the project's commands run once it is let
   *  go; an up that throws lets it go too, and nothing more is run; a window that could not be
   *  held is said first in the log */
  export type InOrder = Table<
    typeof upRecorded,
    [
      [
        args: [upThenCommands: typeof upThenCommands, how: "held"],
        expected: {
          said: [
            "hold",
            "up --skip-post-create (held)",
            "let go",
            "run-user-commands --container-id c1",
          ];
          code: 0;
          result: { outcome: "success"; containerId: "c1"; result: "done" };
          log: "";
        },
      ],
      [
        args: [upThenCommands: typeof upThenCommands, how: "throws"],
        expected: { said: ["hold", "up --skip-post-create (held)", "let go"]; code: "threw" },
      ],
      [
        args: [upThenCommands: typeof upThenCommands, how: "unheld"],
        cond: "matches",
        expected: {
          said: ["hold", "up --skip-post-create", "run-user-commands --container-id c1"];
          log: "the build window could not be held: builds reach secrets' hosts through the proxy";
        },
      ],
    ]
  >;
}

/** The last words of a `devcontainer up` that failed, from its log (the CLI's stderr, then its
 *  stdout), as one line, or undefined. The CLI's own error quotes the command that failed
 *  (`docker buildx build ...`), which says nothing; the reason is what that command printed.
 *  A build: the end of buildkit's summary of the failed step (the last block between
 *  `------` lines). Anything else (a lifecycle command, a pull): the end of the log without
 *  the CLI's own lines. Six lines, 2,000 characters: a reason is a few lines, and the whole
 *  line (with the CLI's 1,000 and the command to read the log) stays under what the host
 *  shows of a VM's line (shared/text.ts, SAFE_MOST). */
export const lastWords = (log: string): string | undefined => {
  // Without the CLI's time and buildkit's step number and seconds: as the tool wrote it.
  const lines = String(log)
    .split(/\r?\n|\r/)
    .map((line) => line.replace(/^\[\d{4}-[^\]]*Z\] ?/, "").replace(/^#\d+ (\d+\.\d+ )?/, ""));
  let words: string[] | undefined;
  for (let at = 0; at < lines.length; at++) {
    if (lines[at] !== "------" || !lines[at + 1]?.startsWith(" > [")) continue;
    const end = lines.indexOf("------", at + 2);
    if (end < 0) break;
    words = lines.slice(at + 2, end).map((line) => line.replace(/^\d+\.\d+ /, ""));
    at = end;
  }
  // The CLI's own lines, wherever they are: its version, its retries, its error, stack and
  // result. They quote the command that failed, not what the command said (a pull that fails
  // leaves five retries of them after the one line that says why).
  words ??= lines.filter(
    (line) =>
      !/^\s*$|^\s+at |^\s*'?(Error: )?Command failed: |^'$|^\[\]$|^Exit code \d+$|^\{"outcome":|^Retrying \(Attempt \d+\) with error\s*$|^Start: Run: |^@devcontainers\/cli \d|control manifest/.test(
        line,
      ),
  );
  // Python's ^^^ under a traceback's line says nothing without the line's columns.
  const last = words
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => !/^[\^~ ]*$/.test(line))
    // A retry says the same again: once.
    .filter((line, at, all) => line !== all[at + 1])
    .slice(-6);
  while (last.length > 1 && last.join(" ⏎ ").length > 2000) last.shift();
  return last.length ? printable(last.join(" ⏎ "), 2000) : undefined;
};

declare namespace lastWords {
  /** a feature that fails in the build: the end of buildkit's block (its last six lines),
   *  not of the log, without buildkit's columns */
  export type Build = Table<
    typeof lastWords,
    [
      [
        args: [
          log: '[2026-12-12T02:34:09.457Z] Cannot write the shared pip path in\r\n#15 6.313 /usr/local/py-utils/venvs/poetry/lib/python3.12/site-packages. Another account\r\n#15 6.313 can change /usr/local/py-utils/venvs. Set PIPX_HOME to a directory only you\r\n#15 6.313 can change.\r\n\n[2026-12-12T02:34:09.864Z] #15 ERROR: process "/bin/sh -c cp -ar /tmp/build-features-src/poetry_1 /tmp/dev-container-features" did not complete successfully: exit code: 1\r\n------\r\n > [dev_containers_target_stage 6/6] RUN --mount=type=bind,from=dev_containers_feature_content_source,source=poetry_1,target=/tmp/build-features-src/poetry_1     cp -ar /tmp/build-features-src/poetry_1 /tmp/dev-container-features\r\n6.403   File "click.core", line 1434, in invoke\r\n6.404   File "click.core", line 783, in invoke\r\n6.404   File "typer.main", line 683, in wrapper\r\n6.404   File "nanolayer.cli.install", line 65, in install_devcontainer_feature\r\n6.404   File "nanolayer.installers.devcontainer_feature.oci_feature_installer", line 131, in install\r\n6.404   File "nanolayer.utils.invoker", line 59, in invoke\r\n6.405 nanolayer.utils.invoker.Invoker.InvokerException: The command \'cd /tmp/tmp69zcxymu && bash -i +H ./install.sh\' failed. error: Return Code: 1. see logs for details.\r\n6.655 ERROR: Feature "Poetry (via pipx)" (ghcr.io/devcontainers-extra/features/poetry) failed to install! Look at the documentation at http://github.com/devcontainers-extra/features/tree/main/src/poetry for help troubleshooting this error.\r\n------\r\n\n[2026-12-12T02:34:09.867Z] Dockerfile.extended:36\r\n--------------------\r\n  36 | >>> RUN --mount=type=bind,from=dev_containers_feature_content_source,source=poetry_1,target=/tmp/build-features-src/poetry_1 \\\r\n--------------------\r\nERROR: failed to build: failed to solve: process "/bin/sh -c cp -ar /tmp/build-features-src/poetry_1 /tmp/dev-container-features" did not complete successfully: exit code: 1\r\n\n[2026-12-12T02:34:09.873Z] Exit code 1\nError: Command failed: docker buildx build --load --build-arg BUILDKIT_INLINE_CACHE=1 -t vsc-dcb-f064a3213f2b-features /tmp/devcontainercli-desolate/empty-folder\n    at g9 (/usr/local/lib/node_modules/@devcontainers/cli/dist/spec-node/devContainersSpecCLI.js:467:1277)\n\n{"outcome":"error","message":"Command failed: docker buildx build --load -t vsc-dcb-f064a3213f2b-features /tmp/devcontainercli-desolate/empty-folder","description":"An error occurred setting up the container."}',
        ],
        expected: 'File "typer.main", line 683, in wrapper ⏎ File "nanolayer.cli.install", line 65, in install_devcontainer_feature ⏎ File "nanolayer.installers.devcontainer_feature.oci_feature_installer", line 131, in install ⏎ File "nanolayer.utils.invoker", line 59, in invoke ⏎ nanolayer.utils.invoker.Invoker.InvokerException: The command \'cd /tmp/tmp69zcxymu && bash -i +H ./install.sh\' failed. error: Return Code: 1. see logs for details. ⏎ ERROR: Feature "Poetry (via pipx)" (ghcr.io/devcontainers-extra/features/poetry) failed to install! Look at the documentation at http://github.com/devcontainers-extra/features/tree/main/src/poetry for help troubleshooting this error.',
      ],
    ]
  >;
  /** a postCreateCommand that fails: the end of what it printed, before the CLI's own stack
   *  and result, without its times */
  export type Lifecycle = Table<
    typeof lastWords,
    [
      [
        args: [
          log: '[2026-12-12T02:32:39.957Z] Running the postCreateCommand from devcontainer.json...\r\n\n[2026-12-12T02:32:40.301Z] Traceback (most recent call last):\n  File "/usr/local/py-utils/bin/pipx", line 6, in <module>\n  File "/usr/local/py-utils/venvs/pipx/lib/python3.12/site-packages/filelock/_native/_unix.py", line 183, in _open_lock_file\n[2026-12-12T02:32:40.304Z]     return open_into(created, self._lock_path, open_flags | os.O_CREAT | os.O_EXCL, open_mode)\n           ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^\n  File "/usr/local/py-utils/venvs/pipx/lib/python3.12/site-packages/filelock/_filesystem/_files.py", line 75, in open_into\n[2026-12-12T02:32:40.304Z]     opened.extend(map(os.open, (path,), (flags,), (mode,)))\n[2026-12-12T02:32:40.304Z] PermissionError: [Errno 13] Permission denied: \'/usr/local/py-utils/venvs/.poetry.lock\'\n[2026-12-12T02:32:40.339Z] postCreateCommand from devcontainer.json failed with exit code 1. Skipping any further user-provided commands.\nError: Command failed: /bin/sh -c umask 0022 && pipx install poetry && poetry --version\n    at Q (/usr/local/lib/node_modules/@devcontainers/cli/dist/spec-node/devContainersSpecCLI.js:233:157)\n    at process.processTicksAndRejections (node:internal/process/task_queues:104:5)\n\n{"outcome":"error","message":"Command failed: /bin/sh -c umask 0022 && pipx install poetry && poetry --version","description":"postCreateCommand from devcontainer.json failed.","containerId":"501d700aac1f"}',
        ],
        expected: 'File "/usr/local/py-utils/venvs/pipx/lib/python3.12/site-packages/filelock/_native/_unix.py", line 183, in _open_lock_file ⏎ return open_into(created, self._lock_path, open_flags | os.O_CREAT | os.O_EXCL, open_mode) ⏎ File "/usr/local/py-utils/venvs/pipx/lib/python3.12/site-packages/filelock/_filesystem/_files.py", line 75, in open_into ⏎ opened.extend(map(os.open, (path,), (flags,), (mode,))) ⏎ PermissionError: [Errno 13] Permission denied: \'/usr/local/py-utils/venvs/.poetry.lock\' ⏎ postCreateCommand from devcontainer.json failed with exit code 1. Skipping any further user-provided commands.',
      ],
    ]
  >;
  /** two failed steps: the last one's */
  export type LastBlock = Table<
    typeof lastWords,
    [
      [
        args: [
          log: "------\n > [a 1/2] RUN one\n1.0 the first\n------\n#9 [b 2/2] RUN two\n------\n > [b 2/2] RUN two\n2.5 the second\n------\nERROR: failed to solve\n",
        ],
        expected: "the second",
      ],
    ]
  >;
  /** an image that cannot be pulled: the CLI's retries and errors quote the command; what is
   *  left is the two lines that say why */
  export type Pull = Table<
    typeof lastWords,
    [
      [
        args: [
          log: '[2026-12-12T18:05:22.719Z] @devcontainers/cli 0.88.0. Node.js v24.18.0. linux 6.8.0-151-generic arm64.\n[2026-12-12T18:05:22.992Z] Error fetching image details: Client network socket disconnected before secure TLS connection was established\n[2026-12-12T18:05:23.021Z] Retrying (Attempt 0) with error \n\t\t\t  \'Command failed: docker pull registry.invalid/dev:1\r\n\'\n[2026-12-12T18:05:27.133Z] Retrying (Attempt 4) with error \n\t\t\t  \'Command failed: docker pull registry.invalid/dev:1\r\n\'\n[2026-12-12T18:05:28.136Z] Command failed: docker inspect --type image registry.invalid/dev:1\n[2026-12-12T18:05:28.136Z] []\n[2026-12-12T18:05:28.136Z] Error response from daemon: No such image: registry.invalid/dev:1\r\n\n[2026-12-12T18:05:28.137Z] Command failed: docker pull registry.invalid/dev:1\nError: Command failed: docker pull registry.invalid/dev:1\n    at g9 (/usr/local/lib/node_modules/@devcontainers/cli/dist/spec-node/devContainersSpecCLI.js:467:1277)\n\n{"outcome":"error","message":"Command failed: docker pull registry.invalid/dev:1","description":"An error occurred setting up the container."}',
        ],
        expected: "Error fetching image details: Client network socket disconnected before secure TLS connection was established ⏎ Error response from daemon: No such image: registry.invalid/dev:1",
      ],
    ]
  >;
  /** compose's pull, tried three times: its error once, without the CLI's `Start: Run:` and
   *  its own fetch of its control manifest, which is not this failure */
  export type Retries = Table<
    typeof lastWords,
    [
      [
        args: [
          log: '[2026-12-12T18:05:22.992Z] Failed to fetch control manifest: Client network socket disconnected\n[2026-12-12T18:05:23.000Z] Start: Run: docker pull registry.invalid/dev:1\n[2026-12-12T18:05:23.100Z] Error response from daemon: failed to resolve reference "registry.invalid/dev:1": EOF\n[2026-12-12T18:05:24.000Z] Start: Run: docker pull registry.invalid/dev:1\n[2026-12-12T18:05:24.100Z] Error response from daemon: failed to resolve reference "registry.invalid/dev:1": EOF\nError: Command failed: docker pull registry.invalid/dev:1\n',
        ],
        expected: 'Error response from daemon: failed to resolve reference "registry.invalid/dev:1": EOF',
      ],
    ]
  >;
  /** an empty log, or only the CLI's own (its result, its error and stack quote the command,
   *  not a reason): nothing */
  export type Nothing = Table<
    typeof lastWords,
    [
      [args: [log: ""], expected: undefined],
      [
        args: [
          log: 'Exit code 1\nError: Command failed: docker pull x:1\n    at Q (cli.js:1:1)\n\n{"outcome":"error","message":"Command failed: docker pull x:1"}',
        ],
        expected: undefined,
      ],
    ]
  >;
  /** odd input: a block that never closes is not a block (the end of the log), and a flood of
   *  one line is cut, the cut marked */
  export type Odd = Table<
    typeof lastWords,
    [
      [
        args: [log: "------\n > [a 1/1] RUN one\n1.0 cut off"],
        expected: "------ ⏎ > [a 1/1] RUN one ⏎ 1.0 cut off",
      ],
      [args: [log: `x${Repeat<"y", 3000>}`], expected: `x${Repeat<"y", 1998>}…`],
    ]
  >;
}

/** What is said of a `devcontainer up` that failed: the CLI's own summary, why (lastWords, or
 *  else the command that failed: all there is), and the command that reads the whole log from
 *  the Mac, since the log is in this VM. Each part is bounded (and a cut is marked) so that
 *  the last always fits in what the host shows of a VM's line (shared/text.ts, SAFE_MOST). */
export const upFailed = (
  result: { description?: string; message?: string },
  log: string,
  workspace: string,
  file: string,
): string => {
  const summary = (result.description ?? result.message ?? "devcontainer up failed").replace(
    /\s+/g,
    " ",
  );
  const cause = lastWords(log) ?? result.message;
  return `${printable(summary, 1000)}${cause ? ` (${printable(cause.replace(/\s+/g, " "), 2000)})` : ""} (the whole log: desolate exec ${workspace} --vm -- cat ${file})`;
};

declare namespace upFailed {
  /** the reason from the log when it has one, the command that failed only when not; and
   *  always how to read the log from the Mac */
  export type Says = Table<
    typeof upFailed,
    [
      [
        args: [
          result: {
            description: "An error occurred setting up the container.";
            message: "Command failed: docker buildx build -t vsc-x-features /tmp/empty";
          },
          log: '------\n > [stage 7/11] RUN ./install.sh\n150.2 ERROR: Feature "Python" failed to install!\n------\n',
          workspace: "app/w1",
          file: "/home/u.guest/.desolate-devcontainer/up.log",
        ],
        expected: 'An error occurred setting up the container. (ERROR: Feature "Python" failed to install!) (the whole log: desolate exec app/w1 --vm -- cat /home/u.guest/.desolate-devcontainer/up.log)',
      ],
      [
        args: [
          result: {
            description: "An error occurred setting up the container.";
            message: "Command failed: docker pull registry.invalid/dev:1";
          },
          log: '{"outcome":"error"}',
          workspace: "app/w1",
          file: "/home/u.guest/.desolate-devcontainer/up.log",
        ],
        expected: "An error occurred setting up the container. (Command failed: docker pull registry.invalid/dev:1) (the whole log: desolate exec app/w1 --vm -- cat /home/u.guest/.desolate-devcontainer/up.log)",
      ],
    ]
  >;
  /** a flood in every part, of the log or of the CLI's result, still leaves the command to
   *  read the log whole at the end of what the host shows of the line (printable's bound) */
  export type Flood = Expect<
    Invoke<
      typeof printable,
      [
        value: Invoke<
          typeof upFailed,
          [
            result: { description: Repeat<"d", 5000>; message: Repeat<"m", 5000> },
            log: Repeat<"w", 5000>,
            workspace: "app/w1",
            file: "/home/u.guest/.desolate-devcontainer/up.log",
          ]
        >,
      ]
    >,
    "endsWith",
    "w…) (the whole log: desolate exec app/w1 --vm -- cat /home/u.guest/.desolate-devcontainer/up.log)"
  >;
  /** and with no words in the log, the CLI's own command, as long, is bounded the same */
  export type FloodNoWords = Expect<
    Invoke<
      typeof printable,
      [
        value: Invoke<
          typeof upFailed,
          [
            result: { description: Repeat<"d", 5000>; message: Repeat<"m", 5000> },
            log: "",
            workspace: "app/w1",
            file: "/home/u.guest/.desolate-devcontainer/up.log",
          ]
        >,
      ]
    >,
    "endsWith",
    "m…) (the whole log: desolate exec app/w1 --vm -- cat /home/u.guest/.desolate-devcontainer/up.log)"
  >;
}

const main = async () => {
  const gone = requester();
  const name = process.argv[2] ?? "";
  const plan = readJson<WorkspacePlan | null>(`/desolate/inbox/workspaces/${name}.json`, null);
  const done = (state: State) => {
    writeJson(STATE, state);
    process.stdout.write(
      state.state === "up"
        ? `devcontainer: up (${state.image}, user ${state.remoteUser}${state.compose ? ", compose" : ""})${state.note ? `; note: ${state.note}` : ""}\n`
        : `devcontainer: ${state.state === "none" ? "none" : "FAILED"}: ${state.why}\n`,
    );
  };
  if (!plan)
    return done({ state: "none", why: `the root sent no plan for the workspace '${name}'` });
  // The domain's environment: the repository it names, else the first checkout with a spec.
  const checkout =
    plan.checkouts.find((c) => c.repo === plan.env && locate(c.path) !== undefined) ??
    plan.checkouts.find((c) => locate(c.path) !== undefined);
  if (!checkout)
    return done({
      state: "none",
      why: "no checkout has a devcontainer.json; this workspace is the VM itself",
    });
  const config = locate(checkout.path)!;
  let spec: Record<string, unknown>;
  try {
    const parsed: unknown = parseJsonc(fs.readFileSync(config, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      throw new Error("it is not an object");
    spec = parsed as Record<string, unknown>;
  } catch (error) {
    return done({
      state: "failed",
      why: `${config} cannot be read: ${(error as Error).message}`,
      config,
    });
  }
  // The VM's own docker daemon, started a moment ago (start.sh) or by this first command
  // (systemd's socket). It is in this VM, so how long it gets is a bound, by the clock: a
  // daemon that has not answered in DOCKER_WAIT_MS is not coming.
  const began = Date.now();
  const docker = await saying("waiting for the VM's docker daemon", async () => {
    while ((await run("docker", ["info"], { timeoutMs: 20_000, signal: gone })).code !== 0) {
      if (gone.aborted || Date.now() - began > DOCKER_WAIT_MS) return false;
      await sleep(500);
    }
    return true;
  });
  if (!docker)
    return done({
      state: "failed",
      why: "the VM's docker daemon is not answering (see /var/lib/desolate/dockerd.log)",
      config,
    });
  const home = os.homedir();
  fs.mkdirSync(`${home}/.desolate-editor`, { recursive: true, mode: 0o700 });
  const instance = /^dsl-([a-z0-9]{1,12})-/.exec(plan.vm)?.[1];
  const merged = overrideOf(spec, checkout.path, home, {
    domain: plan.domain,
    workspace: plan.workspace,
    ...(instance ? { devHostname: devHostname(instance, plan.domain, plan.workspace) } : {}),
  });
  const text = JSON.stringify(merged, null, 2);
  const dir = `${home}/.desolate-devcontainer`;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const override = path.join(dir, "devcontainer.json");
  // A spec that changed since the container was made gets a new container.
  const digest = createHash("sha256").update(text).digest("hex");
  const changed =
    fs.existsSync(override) && readJson<string>(path.join(dir, "digest.json"), "") !== digest;
  fs.writeFileSync(override, text);
  writeJson(path.join(dir, "digest.json"), digest);
  // A spec with features makes the CLI write a lockfile beside it, into the checkout, where
  // an agent's `git add -A` takes it (seen in the promo). Unless the project keeps a
  // lockfile of its own (then it is verified, as the project asked), none is written.
  const lockfile = path.join(
    path.dirname(config),
    path.basename(config).startsWith(".") ? ".devcontainer-lock.json" : "devcontainer-lock.json",
  );
  const noLockfile = fs.existsSync(lockfile) ? [] : ["--no-lockfile"];
  const { code, log, result } = await saying(
    `bringing up the devcontainer of ${checkout.repo} (its image, its features, its own commands)`,
    () =>
      upThenCommands(
        (verb, more) =>
          run(
            "devcontainer",
            [
              verb,
              "--workspace-folder",
              checkout.path,
              "--config",
              config,
              "--override-config",
              override,
              ...more,
            ],
            { idleMs: UP_QUIET_MS, signal: gone, env: { ...process.env, DOCKER_BUILDKIT: "1" } },
          ),
        () => holdWindow(END_TO_END),
        [...noLockfile, ...(changed ? ["--remove-existing-container"] : [])],
      ),
  );
  fs.writeFileSync(path.join(dir, "up.log"), log);
  if (code !== 0 || result.outcome !== "success" || !result.containerId) {
    return done({
      state: "failed",
      why: upFailed(result, log, `${plan.domain}/${plan.workspace}`, `${dir}/up.log`),
      config,
    });
  }
  const id = result.containerId;
  const inspect = await run("docker", [
    "inspect",
    "-f",
    "{{.HostConfig.NetworkMode}} {{.Config.Image}}",
    id,
  ]);
  const [network, image] = inspect.stdout.trim().split(" ");
  // The editor's server is a glibc program: it can run in the container only on glibc.
  const glibc =
    (
      await run("docker", [
        "exec",
        id,
        "sh",
        "-c",
        "ls /lib/ld-linux-*.so.* /lib64/ld-linux-*.so.* 2>/dev/null | head -1",
      ])
    ).stdout.trim() !== "";
  // A repository that keeps files in Git LFS, in a container without git-lfs: committing such
  // a file fails there ("git-lfs: command not found"). Said, not changed: the environment is
  // the project's.
  let usesLfs = false;
  try {
    usesLfs = /filter=lfs/.test(
      fs.readFileSync(path.join(checkout.path, ".gitattributes"), "utf8"),
    );
  } catch {
    /* no .gitattributes */
  }
  const lfsMissing =
    usesLfs && (await run("docker", ["exec", id, "sh", "-c", "git lfs version"])).code !== 0;
  // Who commits from the editor and its terminals: the workspace's identity (init.ts: the
  // person's, from the Mac), unless the container's user has one of its own. Without it a
  // first `git commit` in the editor failed with "Please tell me who you are". A fallback of
  // desolate's own (`...desolate.invalid`) is replaced, as in the VM (init.ts).
  const identity = [
    plan.author?.name ?? `${plan.domain}/${plan.workspace}`,
    plan.author?.email ?? `${plan.workspace}@${plan.domain}.desolate.invalid`,
  ];
  await run("docker", [
    "exec",
    "-u",
    result.remoteUser ?? "root",
    id,
    "sh",
    "-c",
    'case "$(git config --global user.email 2>/dev/null)" in ""|*.desolate.invalid) git config --global user.name "$1" && git config --global user.email "$2" ;; esac',
    "_",
    ...identity,
  ]);
  // And the domain's repositories by their GitHub addresses, as in the VM (git-urls.ts).
  for (const args of urlRules(plan.repos ?? plan.checkouts.map((c) => c.repo)))
    await run("docker", [
      "exec",
      "-u",
      result.remoteUser ?? "root",
      id,
      "git",
      "config",
      "--global",
      ...args,
    ]);
  // A compose service's own network, reached from the VM (bridge.ts): its listeners, its
  // `service:port` forwards, and the editor's server when it runs there.
  const compose = spec.dockerComposeFile !== undefined;
  const bridged = compose && network !== "host" && glibc && (await startSvcnet(id));
  // The environment `devcontainer exec` gives a command (remoteEnv, and what its probe of the
  // user's login shell finds), worked out once, here: enter.sh then enters with `docker
  // exec` and this, in 20 ms rather than the CLI's 300 to 400 (measured on the M1), every
  // `desolate exec` and every editor terminal. Made again whenever the container is.
  const probed = await run(
    "devcontainer",
    [
      "exec",
      "--workspace-folder",
      checkout.path,
      "--config",
      config,
      "--override-config",
      override,
      "sh",
      "-c",
      "env -0 2>/dev/null || env",
    ],
    { timeoutMs: 120_000, signal: gone },
  );
  const execEnv = path.join(dir, "exec-env.json");
  fs.rmSync(execEnv, { force: true });
  if (probed.code === 0) {
    const entries = (
      probed.stdout.includes("\0") ? probed.stdout.split("\0") : probed.stdout.split("\n")
    ).filter(
      (entry) =>
        /^[A-Za-z_][A-Za-z0-9_]*=/.test(entry) &&
        !/^(PWD|OLDPWD|SHLVL|_|TERM|HOSTNAME)=/.test(entry),
    );
    fs.writeFileSync(
      execEnv,
      JSON.stringify({ containerId: id, user: result.remoteUser ?? "root", env: entries }),
      { mode: 0o600 },
    );
  }
  const settingsNote = settingsLeftOut(spec);
  const forwardsNote = forwardsLeftOut(spec);
  const notes = [
    ...(settingsNote ? [settingsNote] : []),
    ...(compose && forwardsNote.length
      ? [`forwardPorts entries that are not forwarded: ${forwardsNote.join(", ")}`]
      : []),
    ...(lfsMissing
      ? [
          "this repository keeps files in Git LFS and the container has no git-lfs, so committing them fails there; add the feature ghcr.io/devcontainers/features/git-lfs:1 to its devcontainer.json",
        ]
      : []),
    ...(compose && network !== "host" && !bridged
      ? [
          `its service's ports are not forwarded and the editor runs in the VM: ${glibc ? "desolate's port relay did not start in it" : "it is not a glibc container, which desolate's port relay and the editor need"}`,
        ]
      : []),
  ];
  done({
    state: "up",
    containerId: id,
    remoteUser: result.remoteUser ?? "root",
    folder: result.remoteWorkspaceFolder ?? checkout.path,
    config,
    override,
    checkout: checkout.path,
    hostNetwork: network === "host",
    glibc,
    compose,
    extensions: extensionsOf(spec),
    ...(settingsOf(spec) ? { settings: settingsOf(spec) } : {}),
    // Whole: what shows it fits it (the host bounds what a VM says, and marks a cut).
    image: compose ? `service ${String(spec.service)}` : String(spec.image ?? image ?? "built"),
    ...(bridged ? { bridge: SVCNET, forwards: forwardsOf(spec) } : {}),
    ...(notes.length ? { note: notes.join("; ") } : {}),
  });
};

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) await main();
