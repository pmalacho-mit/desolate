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
//     domain's CA;
//   - in a domain with secrets, images that trust that CA in place of the ones its build
//     starts from (trustingSpec), so the build's own fetches from a secret's host verify.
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
import { printable } from "../shared/text.ts";
import { urlRules } from "./git-urls.ts";
import { requester, saying } from "../shared/step.ts";
// In-source tests (suede.nests: `npm run test:nests`). Types only: erased when node runs this.
import type {
  Expect,
  Invoke,
  Repeat,
  Table,
  TempDir,
} from "../../suede.nests/dsl.import.meta.vitest.ts";
import type { specTrusted, specWithSettingsOf } from "../.harness/workspace-files.ts";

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

/** The domain's CA as the root left it in the inbox (root/proxy/secrets.ts, publish): one
 *  certificate and nothing more, or null. It is copied into an image, so a file that holds
 *  anything else (a key above all) is not taken. */
export const caOf = (pem: string): string | null =>
  /^-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+-----END CERTIFICATE-----\n?$/.test(pem)
    ? pem
    : null;

declare namespace caOf {
  /** a certificate is taken as it is */
  export type Certificate = Expect<
    Invoke<
      typeof caOf,
      [
        pem: "-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUQ0FfZXhhbXBsZQ==\n-----END CERTIFICATE-----\n",
      ]
    >,
    "=",
    "-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUQ0FfZXhhbXBsZQ==\n-----END CERTIFICATE-----\n"
  >;
  /** a key, a certificate with a key after it, and anything else are not */
  export type NotACertificate = Table<
    typeof caOf,
    [
      [
        args: [pem: "-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----\n"],
        expected: null,
      ],
      [
        args: [
          pem: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----\n",
        ],
        expected: null,
      ],
      [args: [pem: ""], expected: null],
    ]
  >;
}

/** Which trust store an image has, as its own shell finds it: `debian` (Debian, Ubuntu and
 *  Alpine take added certificates from /usr/local/share/ca-certificates), `rhel` (the RHEL
 *  family's /etc/pki/ca-trust), or nothing; and `bundle` after it when the store's bundle of
 *  every root is there already (it is not before Debian's ca-certificates is installed). */
const TRUST_PROBE =
  'if [ -f /etc/debian_version ] || [ -f /etc/alpine-release ]; then s=debian b=/etc/ssl/certs/ca-certificates.crt; elif command -v update-ca-trust >/dev/null 2>&1; then s=rhel b=/etc/pki/tls/certs/ca-bundle.crt; else exit 0; fi; if [ -f "$b" ]; then echo "$s bundle"; else echo "$s"; fi';

/** Where each store takes an added certificate from (so its own tool, run later by a feature
 *  or a package's install, keeps it), and its bundle of every root. */
const STORES = {
  debian: {
    anchor: "/usr/local/share/ca-certificates/desolate-domain.crt",
    bundle: "/etc/ssl/certs/ca-certificates.crt",
  },
  rhel: {
    anchor: "/etc/pki/ca-trust/source/anchors/desolate-domain.crt",
    bundle: "/etc/pki/tls/certs/ca-bundle.crt",
  },
};

/** The Dockerfile of an image made FROM the project's (build argument DESOLATE_BASE) that
 *  trusts the domain's CA (`desolate-domain.crt` beside it), for the store TRUST_PROBE found,
 *  or null for none. Root adds it, and the image's own user (DESOLATE_USER) is put back.
 *  The certificate is appended to the bundle as it is, not the bundle made again: running
 *  update-ca-certificates writes it anew from its sources and drops a root the image added
 *  to it by hand (measured on Ubuntu 24.04). A store with no bundle yet (Debian without the
 *  ca-certificates package) gets the certificate where that package's install takes it from.
 *  Measured behind a secret on github.com (Ubuntu 24.04's devcontainers base,
 *  python:3.12-slim): curl, git, wget, python's urllib and pip 25 take the bundle; node takes
 *  none of it (NODE_EXTRA_CA_CERTS names the certificate) and requests takes certifi's
 *  (REQUESTS_CA_BUNDLE names the bundle, where there is one: named and missing, requests
 *  fails everywhere). A variable the image (`env`) sets already is its own, and kept. */
export const trustDockerfile = (store: string, user: string, env: string[]): string | null => {
  const [kind, bundle] = store.trim().split(" ");
  const way = kind === "debian" || kind === "rhel" ? STORES[kind] : null;
  if (!way) return null;
  const theirs = (name: string) => env.some((entry) => entry.startsWith(`${name}=`));
  return [
    "ARG DESOLATE_BASE",
    "FROM ${DESOLATE_BASE}",
    ...(user ? ["USER root"] : []),
    `COPY desolate-domain.crt ${way.anchor}`,
    ...(bundle === "bundle" ? [`RUN cat ${way.anchor} >>${way.bundle}`] : []),
    ...(theirs("NODE_EXTRA_CA_CERTS") ? [] : [`ENV NODE_EXTRA_CA_CERTS=${way.anchor}`]),
    ...(bundle === "bundle" && !theirs("REQUESTS_CA_BUNDLE")
      ? [`ENV REQUESTS_CA_BUNDLE=${way.bundle}`]
      : []),
    ...(user ? ["ARG DESOLATE_USER", "USER ${DESOLATE_USER}"] : []),
    "",
  ].join("\n");
};

declare namespace trustDockerfile {
  /** Debian, Ubuntu and Alpine: the certificate appended to the bundle and kept where their
   *  tool takes it from, and the image's own user put back after root added it */
  export type Debian = Expect<
    Invoke<
      typeof trustDockerfile,
      [store: "debian bundle\n", user: "vscode", env: ["PATH=/usr/bin"]]
    >,
    "=",
    "ARG DESOLATE_BASE\nFROM ${DESOLATE_BASE}\nUSER root\nCOPY desolate-domain.crt /usr/local/share/ca-certificates/desolate-domain.crt\nRUN cat /usr/local/share/ca-certificates/desolate-domain.crt >>/etc/ssl/certs/ca-certificates.crt\nENV NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/desolate-domain.crt\nENV REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt\nARG DESOLATE_USER\nUSER ${DESOLATE_USER}\n"
  >;
  /** a store with no bundle yet: nothing appended, and none named for requests (one named
   *  and missing would fail requests toward every host, not only a secret's) */
  export type NoBundleYet = Expect<
    Invoke<typeof trustDockerfile, [store: "debian\n", user: "", env: []]>,
    "=",
    "ARG DESOLATE_BASE\nFROM ${DESOLATE_BASE}\nCOPY desolate-domain.crt /usr/local/share/ca-certificates/desolate-domain.crt\nENV NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/desolate-domain.crt\n"
  >;
  /** the RHEL family's anchors and bundle; an image whose user is root already gets no USER */
  export type Rhel = Expect<
    Invoke<typeof trustDockerfile, [store: "rhel bundle\n", user: "", env: []]>,
    "=",
    "ARG DESOLATE_BASE\nFROM ${DESOLATE_BASE}\nCOPY desolate-domain.crt /etc/pki/ca-trust/source/anchors/desolate-domain.crt\nRUN cat /etc/pki/ca-trust/source/anchors/desolate-domain.crt >>/etc/pki/tls/certs/ca-bundle.crt\nENV NODE_EXTRA_CA_CERTS=/etc/pki/ca-trust/source/anchors/desolate-domain.crt\nENV REQUESTS_CA_BUNDLE=/etc/pki/tls/certs/ca-bundle.crt\n"
  >;
  /** a base that names its own roots for node or requests keeps them: neither is set over it
   *  (the control, Debian above, sets both) */
  export type TheirsKept = Expect<
    Invoke<
      typeof trustDockerfile,
      [
        store: "debian bundle\n",
        user: "",
        env: ["NODE_EXTRA_CA_CERTS=/corp.pem", "REQUESTS_CA_BUNDLE=/corp-all.pem"],
      ]
    >,
    "excludes",
    "ENV "
  >;
  /** a store the probe did not find (distroless, scratch, another family): none is guessed */
  export type Unknown = Table<
    typeof trustDockerfile,
    [
      [args: [store: "", user: "", env: []], expected: null],
      [args: [store: "arch", user: "", env: []], expected: null],
    ]
  >;
}

/** The made image's name: everything it is made of, and the domain it is for. Another domain
 *  (whose proxy signs with another CA), a CA made again (keys renewed, the domain made anew),
 *  another base image or another recipe is another name, and so another image, never this
 *  one. */
export const trustTag = (
  domain: string,
  ca: string,
  base: string,
  recipe: string,
  user: string,
): string =>
  `desolate-trust:${createHash("sha256").update([domain, ca, base, recipe, user].join("\0")).digest("hex").slice(0, 16)}`;

declare namespace trustTag {
  /** one name for one domain, CA, base and user; any of them changed is another */
  export type Keyed = Table<
    typeof trustTag,
    [
      [
        args: [domain: "acme", ca: "CA-1", base: "sha256:aa", recipe: "F", user: "vscode"],
        expected: "desolate-trust:1ded79ac1b08f390",
      ],
      [
        args: [domain: "other", ca: "CA-1", base: "sha256:aa", recipe: "F", user: "vscode"],
        expected: "desolate-trust:64b809be676ebff2",
      ],
      [
        args: [domain: "acme", ca: "CA-2", base: "sha256:aa", recipe: "F", user: "vscode"],
        expected: "desolate-trust:eb2237327172a045",
      ],
      [
        args: [domain: "acme", ca: "CA-1", base: "sha256:bb", recipe: "F", user: "vscode"],
        expected: "desolate-trust:30347b3ede5bec04",
      ],
      [
        args: [domain: "acme", ca: "CA-1", base: "sha256:aa", recipe: "F", user: "root"],
        expected: "desolate-trust:88e62ac1b9226c86",
      ],
    ]
  >;
}

/** What a note says of something built as main builds it, and why. */
const asItIs = (what: string, why: string) =>
  `${what} is built as it is, without the domain's CA (${why}), so a build step of it that fetches from a secret's host fails its certificate check`;

/** The images a Dockerfile builds FROM, each once, as BuildKit names them when it looks for a
 *  named build context of that name (Docker Hub's short form, without `:latest`), with its
 *  global ARGs filled in as docker fills them (`args`, the build's arguments, over their
 *  defaults). Not `scratch` or an earlier stage, which need nothing. Left as main builds them,
 *  each with a note: a name of arguments that have no value here; a base some FROM gives a
 *  platform (the made image is this VM's, and BuildKit, asked for another platform, looks
 *  for it in a registry instead); and a base a stage is named after (BuildKit takes a named
 *  context of a stage's name in place of the stage, and skips its steps). */
export const basesOf = (
  dockerfile: string,
  args: Record<string, unknown> = {},
): { bases: string[]; notes: string[] } => {
  const tick = /^(\s*#.*\n)*\s*#\s*escape\s*=\s*`/i.test(dockerfile);
  const lines = dockerfile.replace(tick ? /`\r?\n/g : /\\\r?\n/g, " ").split(/\r?\n/);
  const FROM = /^\s*FROM\s+((?:--\S+\s+)*)(\S+)(?:\s+AS\s+(\S+))?\s*$/i;
  const stages = new Set(lines.flatMap((line) => FROM.exec(line)?.[3]?.toLowerCase() ?? []));
  const values = new Map<string, string | undefined>();
  const earlier = new Set<string>();
  const found: { base: string; platform: boolean }[] = [];
  const notes: string[] = [];
  let first = true;
  for (const line of lines) {
    const arg = /^\s*ARG\s+(.*)$/i.exec(line);
    // Only the ARGs before the first FROM are in scope of a FROM.
    if (arg && first)
      for (const word of arg[1]!.trim().split(/\s+/)) {
        const [name = "", value] = word.split(/=(.*)/s);
        const given = args[name];
        values.set(name, typeof given === "string" ? given : value?.replace(/^"(.*)"$/s, "$1"));
      }
    const from = FROM.exec(line);
    if (!from) continue;
    first = false;
    const raw = from[2]!;
    let unknown = false;
    const expanded = raw.replace(
      /\$\{(\w+)(?:(:?[-+])([^}]*))?\}|\$(\w+)/g,
      (_, braced: string, op: string | undefined, word: string, bare: string) => {
        const value = values.get(braced ?? bare);
        const set = value !== undefined && (!op?.startsWith(":") || value !== "");
        const out = op?.endsWith("-") ? (set ? value : word) : op ? (set ? word : "") : value;
        if (out === undefined || out.includes("$")) unknown = true;
        return out ?? "";
      },
    );
    // An earlier stage, by its name (this line's own stage is not one yet).
    const refers = earlier.has(expanded.toLowerCase());
    if (from[3]) earlier.add(from[3].toLowerCase());
    if (unknown) {
      notes.push(
        asItIs(
          `its FROM ${printable(raw, 120)}`,
          "it is named by a build argument with no value here",
        ),
      );
      continue;
    }
    const name = expanded.replace(
      /^(?:docker\.io|index\.docker\.io)\/(?:library\/(?=[^/]+$))?/,
      "",
    );
    const base = /@/.test(name) ? name : name.replace(/:latest$/, "");
    if (base === "scratch" || refers) continue;
    found.push({ base, platform: /--platform[=\s]/.test(from[1]!) });
  }
  const bases: string[] = [];
  const left = new Set<string>();
  for (const { base } of found) {
    if (bases.includes(base) || left.has(base)) continue;
    const why = found.some((f) => f.base === base && f.platform)
      ? "a FROM of it names a platform"
      : stages.has(base.toLowerCase())
        ? "a stage has its name"
        : null;
    if (why) {
      left.add(base);
      notes.push(asItIs(`its base ${printable(base, 120)}`, why));
    } else bases.push(base);
  }
  return { bases, notes };
};

declare namespace basesOf {
  /** each image a stage is built from, once, in BuildKit's short form, with its global ARGs
   *  filled in (the build's arguments over their defaults) and lines continued */
  export type Bases = Table<
    typeof basesOf,
    [
      [
        args: [dockerfile: "FROM node:22\nRUN npm ci\n"],
        expected: { bases: ["node:22"]; notes: [] },
      ],
      [
        args: [
          dockerfile: "from docker.io/library/debian:latest as run\nFROM mcr.microsoft.com/devcontainers/base:ubuntu\nFROM run\n",
        ],
        expected: { bases: ["debian", "mcr.microsoft.com/devcontainers/base:ubuntu"]; notes: [] },
      ],
      [
        args: [
          dockerfile: 'ARG VARIANT=3.12\nARG REG="mcr.microsoft.com"\nFROM ${REG}/devcontainers/python:1-${VARIANT}\nFROM python:$VARIANT-slim AS two\nFROM node:${NODE:-22}\n',
          args: { VARIANT: "3.11" },
        ],
        expected: {
          bases: ["mcr.microsoft.com/devcontainers/python:1-3.11", "python:3.11-slim", "node:22"];
          notes: [];
        },
      ],
      [
        args: [dockerfile: "FROM \\\n  node:22 \\\n  AS build\nFROM build\n"],
        expected: { bases: ["node:22"]; notes: [] },
      ],
    ]
  >;
  /** scratch, an earlier stage, and a FROM in a comment or a command: nothing, and nothing said */
  export type NotImages = Table<
    typeof basesOf,
    [
      [
        args: [
          dockerfile: "FROM node:22 AS deps\nFROM deps AS build\nFROM scratch\n# FROM x\nRUN echo FROM y\n",
        ],
        expected: { bases: ["node:22"]; notes: [] },
      ],
    ]
  >;
  /** left as main builds them, and said: a base some FROM gives a platform (every FROM of it,
   *  since the context would be looked up for each), a base a stage is named after (whose steps
   *  BuildKit would skip), and a name of arguments with no value here */
  export type AsItIs = Table<
    typeof basesOf,
    [
      [
        args: [
          dockerfile: "FROM --platform=linux/amd64 node:22\nFROM node:22 AS two\nFROM python:3.12\n",
        ],
        expected: {
          bases: ["python:3.12"];
          notes: [
            "its base node:22 is built as it is, without the domain's CA (a FROM of it names a platform), so a build step of it that fetches from a secret's host fails its certificate check",
          ];
        },
      ],
      [
        args: [dockerfile: "FROM node AS node\nRUN touch /made\nFROM node\nRUN test -f /made\n"],
        expected: {
          bases: [];
          notes: [
            "its base node is built as it is, without the domain's CA (a stage has its name), so a build step of it that fetches from a secret's host fails its certificate check",
          ];
        },
      ],
      [
        args: [dockerfile: "ARG V\nFROM python:${V}\nFROM ${OTHER}\n"],
        expected: {
          bases: [];
          notes: [
            "its FROM python:${V} is built as it is, without the domain's CA (it is named by a build argument with no value here), so a build step of it that fetches from a secret's host fails its certificate check",
            "its FROM ${OTHER} is built as it is, without the domain's CA (it is named by a build argument with no value here), so a build step of it that fetches from a secret's host fails its certificate check",
          ];
        },
      ],
    ]
  >;
}

/** The image a build starts from, in a domain with secrets: the project's `image`, made into
 *  one that trusts the domain's CA (trustDockerfile), since the secrets proxy signs every
 *  connection to a secret's host with it and a build's own steps (a feature's install, a
 *  Dockerfile's RUN) trusted nothing of the domain's: the docker-outside-of-docker feature
 *  failed "SSL certificate problem: unable to get local issuer certificate" on github.com.
 *  Nothing is passed around the proxy: the build is inspected like everything else.
 *  Made once and kept by name (trustTag): one already made needs no probe. It is made from
 *  the very image its name was keyed by (its digest, when it has one). The base is pulled by
 *  the VM's docker daemon, which trusts the CA already (net/trust-ca.sh runs before it
 *  starts). When the image cannot be made to trust it, the build goes as it always went, from
 *  the project's own image, and the note says why. */
export const trustedBase = async (
  image: string,
  domain: string,
  ca: string,
  dir: string,
  signal: AbortSignal,
): Promise<{ image: string; note?: string }> => {
  const docker = (args: string[]) => run("docker", args, { idleMs: UP_QUIET_MS, signal });
  const shown = printable(image, 200);
  // `with`: an image made by `docker import` has no Config fields at all, and `.Config.User`
  // fails on it.
  const inspect = () =>
    docker([
      "image",
      "inspect",
      "-f",
      "{{.Id}}\n{{json .RepoDigests}}\n{{with .Config}}{{.User}}\n{{json .Env}}{{end}}",
      image,
    ]);
  let seen = await inspect();
  // Not here yet: pulled now, as `up` would.
  if (seen.code !== 0 && (await docker(["pull", image])).code === 0) seen = await inspect();
  if (seen.code !== 0)
    return { image, note: asItIs(`its image ${shown}`, "it could not be pulled here") };
  const [id = "", digests = "", user = "", envJson = ""] = seen.stdout.split("\n");
  const list = (json: string): string[] => {
    try {
      const value: unknown = JSON.parse(json);
      return Array.isArray(value) ? value.filter((v) => typeof v === "string") : [];
    } catch {
      return [];
    }
  };
  const env = list(envJson);
  const tag = trustTag(domain, ca, id, `${TRUST_PROBE}\n${trustDockerfile}`, user);
  const kept = ["NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE"].filter((name) =>
    env.some((entry) => entry.startsWith(`${name}=`)),
  );
  const said = kept.length
    ? `its image ${shown} names its own ${kept.join(" and ")}, which are kept: what reads ${kept.length > 1 ? "them" : "it"} in its build does not trust the domain's CA, and fails its certificate check toward a secret's host`
    : undefined;
  if ((await docker(["image", "inspect", "-f", "{{.Id}}", tag])).code === 0)
    return { image: tag, ...(said ? { note: said } : {}) };
  const probed = await docker([
    "run",
    "--rm",
    "--network=none",
    "--user=0:0",
    "--entrypoint=/bin/sh",
    image,
    "-c",
    TRUST_PROBE,
  ]);
  const dockerfile = probed.code === 0 ? trustDockerfile(probed.stdout, user, env) : null;
  if (!dockerfile)
    return {
      image,
      note: `${asItIs(`its image ${shown}`, "it has no trust store desolate can add the CA to: Debian's, Ubuntu's, Alpine's or the RHEL family's")}: base it on one of those, or make that fetch in postCreateCommand, which runs in the container that trusts the CA`,
    };
  // Only the certificate and the Dockerfile are in the build's context: nothing else of the
  // VM's is sent to docker.
  const context = path.join(dir, "trust");
  fs.rmSync(context, { recursive: true, force: true });
  fs.mkdirSync(context, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(context, "Dockerfile"), dockerfile);
  fs.writeFileSync(path.join(context, "desolate-domain.crt"), ca, { mode: 0o644 });
  const built = await run(
    "docker",
    [
      "build",
      "--tag",
      tag,
      "--build-arg",
      `DESOLATE_BASE=${list(digests)[0] ?? image}`,
      ...(user ? ["--build-arg", `DESOLATE_USER=${user}`] : []),
      context,
    ],
    { idleMs: UP_QUIET_MS, signal, env: { ...process.env, DOCKER_BUILDKIT: "1" } },
  );
  if (built.code !== 0)
    return {
      image,
      note: asItIs(
        `its image ${shown}`,
        `the CA could not be added to it: ${printable(lastWords(`${built.stderr}\n${built.stdout}`) ?? "docker build failed", 500)}`,
      ),
    };
  return { image: tag, ...(said ? { note: said } : {}) };
};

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

type Trusted = (image: string) => Promise<{ image: string; note?: string }>;
/** A compose service as `docker compose config` writes it: a build's context is absolute. */
type Service = {
  image?: string;
  platform?: string;
  pull_policy?: string;
  build?: {
    context?: string;
    dockerfile?: string;
    dockerfile_inline?: string;
    args?: Record<string, unknown>;
  };
};

/** Each base of a Dockerfile (basesOf) that `trusted` made an image for, and the notes. */
const contextsOf = async (dockerfile: string, args: unknown, trusted: Trusted) => {
  const found = basesOf(
    dockerfile,
    typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {},
  );
  const contexts: Record<string, string> = {};
  const notes = [...found.notes];
  for (const base of found.bases) {
    const made = await trusted(base);
    if (made.image !== base) contexts[base] = `docker-image://${made.image}`;
    if (made.note) notes.push(made.note);
  }
  return { contexts, notes };
};

const readOr = (file: string): string => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return ""; // the build says it is missing
  }
};

/** The spec as the CLI is given it in a domain with secrets: each image its build starts from
 *  made to trust the domain's CA by `trusted` (trustedBase), and nothing else changed. An
 *  `image` is replaced by the one made from it. A Dockerfile's bases are swapped in BuildKit's
 *  own way, a named build context for each, so the Dockerfile is built as it is written, only
 *  from images that trust the CA: for a single container in `build.options` (which the CLI
 *  passes to its build, features or not), for compose in a compose file of desolate's after
 *  the project's (`dir`), for the primary service: named contexts when it builds, else its
 *  image (the one its features are built on). Compose merges it into the project's
 *  (additional_contexts by name, the project's own kept; measured with compose 2.40). The
 *  file's name is its content's, so a new CA changes the spec, and the container (and the
 *  primary service's image) is made again. Another service is left as it is: `up` builds its
 *  image only when there is none, so a made base would be the CA of the day it was first
 *  built (measured with compose 2.40). Whatever cannot be made to trust the CA with certainty
 *  is built as main builds it, and a note says so: a platform asked for (the made image is
 *  this VM's), a pull policy that would pull the made image, a value only the CLI fills in,
 *  compose files that cannot be read (`services` answers null). */
export const trustingSpec = async (
  spec: Record<string, unknown>,
  folder: string,
  dir: string,
  trusted: Trusted,
  services: (files: string[]) => Promise<Record<string, Service> | null>,
): Promise<{ spec: Record<string, unknown>; notes: string[] }> => {
  if (spec.dockerComposeFile !== undefined) {
    const theirs = [spec.dockerComposeFile].flat().filter((f) => typeof f === "string");
    const read = await services(theirs.map((f) => path.resolve(folder, f)));
    if (!read)
      return {
        spec,
        notes: [asItIs("each of its compose services", "its compose files could not be read")],
      };
    const notes: string[] = [];
    let ours: Service | { build: { additional_contexts: object } } | undefined;
    for (const [name, service] of Object.entries(read)) {
      const what = `its service ${printable(name, 60)}`;
      if (name !== spec.service) {
        if (service.build)
          notes.push(asItIs(what, "desolate makes only the primary service's images trust it"));
      } else if (service.platform)
        notes.push(asItIs(what, `it names the platform ${printable(service.platform, 40)}`));
      else if (service.build) {
        const {
          context = folder,
          dockerfile = "Dockerfile",
          dockerfile_inline,
          args,
        } = service.build;
        const made = await contextsOf(
          dockerfile_inline ?? readOr(path.resolve(context, dockerfile)),
          args,
          trusted,
        );
        notes.push(...made.notes);
        if (Object.keys(made.contexts).length)
          ours = { build: { additional_contexts: made.contexts } };
      } else if (typeof service.image === "string") {
        // Compose's default (missing) and the two that never pull keep a local image.
        if (!["missing", "if_not_present", "never", undefined].includes(service.pull_policy))
          notes.push(
            asItIs(
              what,
              `its pull_policy ${printable(String(service.pull_policy), 40)} would pull the image desolate made`,
            ),
          );
        else {
          const made = await trusted(service.image);
          if (made.note) notes.push(made.note);
          if (made.image !== service.image) ours = { image: made.image };
        }
      }
    }
    if (!ours) return { spec, notes };
    const text = `${JSON.stringify({ services: { [String(spec.service)]: ours } }, null, 2)}\n`;
    const file = path.join(
      dir,
      `trust-compose-${createHash("sha256").update(text).digest("hex").slice(0, 12)}.json`,
    );
    fs.writeFileSync(file, text);
    return { spec: { ...spec, dockerComposeFile: [...theirs, file] }, notes };
  }
  const build =
    typeof spec.build === "object" && spec.build !== null && !Array.isArray(spec.build)
      ? (spec.build as Record<string, unknown>)
      : {};
  const file =
    typeof build.dockerfile === "string"
      ? build.dockerfile
      : typeof spec.dockerFile === "string"
        ? spec.dockerFile
        : undefined;
  if (file === undefined) {
    if (typeof spec.image !== "string") return { spec, notes: [] };
    if (spec.image.includes("${"))
      return {
        spec,
        notes: [asItIs(`its image ${printable(spec.image, 120)}`, "the CLI fills in its name")],
      };
    const made = await trusted(spec.image);
    return { spec: { ...spec, image: made.image }, notes: made.note ? [made.note] : [] };
  }
  const theirs = Array.isArray(build.options) ? build.options : [];
  if (theirs.some((o) => typeof o === "string" && /^--platform(=|$)/.test(o)))
    return { spec, notes: [asItIs("its image", "its build.options name a platform")] };
  const args = build.args as Record<string, unknown> | undefined;
  if (Object.values(args ?? {}).some((v) => typeof v === "string" && v.includes("${")))
    return { spec, notes: [asItIs("its image", "the CLI fills in its build.args")] };
  const { contexts, notes } = await contextsOf(readOr(path.resolve(folder, file)), args, trusted);
  if (!Object.keys(contexts).length) return { spec, notes };
  const options = [
    ...theirs,
    ...Object.entries(contexts).flatMap(([base, image]) => ["--build-context", `${base}=${image}`]),
  ];
  return { spec: { ...spec, build: { ...build, options } }, notes };
};

declare namespace trustingSpec {
  /** an image is replaced by the one made from it; a Dockerfile's bases are swapped by named
   *  build contexts after the project's own options, its ARGs filled in from build.args; a
   *  base that cannot be made to trust the CA is built from as it is, and said */
  export type Single = Table<
    typeof specTrusted,
    [
      [
        args: [spec: { image: "node:22"; remoteUser: "node" }],
        expected: { spec: { image: "desolate-trust:node:22"; remoteUser: "node" }; notes: [] },
      ],
      [
        args: [
          spec: { build: { dockerfile: "Dockerfile"; options: ["--network=host"] } },
          dockerfile: "FROM node:22 AS deps\nFROM busybox\nFROM deps\n",
        ],
        expected: {
          spec: {
            build: {
              dockerfile: "Dockerfile";
              options: [
                "--network=host",
                "--build-context",
                "node:22=docker-image://desolate-trust:node:22",
              ];
            };
          };
          notes: ["busybox has no trust store"];
        },
      ],
      [
        args: [
          spec: { build: { dockerfile: "Dockerfile"; args: { V: "3.11" } } },
          dockerfile: "ARG V=3.12\nFROM python:${V}\n",
        ],
        expected: {
          spec: {
            build: {
              dockerfile: "Dockerfile";
              args: { V: "3.11" };
              options: ["--build-context", "python:3.11=docker-image://desolate-trust:python:3.11"];
            };
          };
          notes: [];
        },
      ],
    ]
  >;
  /** compose: a file of desolate's after the project's, for the primary service only: its
   *  image when it builds none; another service that builds is left as main builds it, and
   *  said; one that only runs an image needs nothing */
  export type Compose = Expect<
    Invoke<
      typeof specTrusted,
      [
        spec: { dockerComposeFile: "compose.yml"; service: "app" },
        dockerfile: "FROM python:3.12\n",
        services: {
          app: { image: "node:22" };
          db: { image: "postgres:16" };
          worker: { build: { context: "DIR" } };
        },
      ]
    >,
    "=",
    {
      spec: {
        dockerComposeFile: ["compose.yml", "DIR/trust-compose-4f70a8a2a675.json"];
        service: "app";
      };
      notes: [
        "its service worker is built as it is, without the domain's CA (desolate makes only the primary service's images trust it), so a build step of it that fetches from a secret's host fails its certificate check",
      ];
      written: { services: { app: { image: "desolate-trust:node:22" } } };
    }
  >;
  /** the primary service that builds: named contexts for its bases, its own args filled in */
  export type ComposeBuild = Expect<
    Invoke<
      typeof specTrusted,
      [
        spec: { dockerComposeFile: "compose.yml"; service: "app" },
        dockerfile: "ARG V\nFROM python:${V}\n",
        services: { app: { build: { context: "DIR"; args: { V: "3.12" } } } },
      ]
    >,
    "matches",
    {
      written: {
        services: {
          app: {
            build: {
              additional_contexts: { "python:3.12": "docker-image://desolate-trust:python:3.12" };
            };
          };
        };
      };
    }
  >;
  /** as main builds it, and said: compose files that cannot be read, a primary service that
   *  names a platform or pulls always, build.options with a platform, names the CLI fills in;
   *  and with nothing that can be made to trust the CA, or nothing to build, the spec as it is */
  export type AsItIs = Table<
    typeof specTrusted,
    [
      [
        args: [
          spec: { dockerComposeFile: "compose.yml"; service: "app" },
          dockerfile: "",
          services: null,
        ],
        expected: {
          spec: { dockerComposeFile: "compose.yml"; service: "app" };
          notes: [
            "each of its compose services is built as it is, without the domain's CA (its compose files could not be read), so a build step of it that fetches from a secret's host fails its certificate check",
          ];
        },
      ],
      [
        args: [
          spec: { dockerComposeFile: ["a.yml", "b.yml"]; service: "app" },
          dockerfile: "",
          services: { app: { image: "node:22"; pull_policy: "always" } },
        ],
        expected: {
          spec: { dockerComposeFile: ["a.yml", "b.yml"]; service: "app" };
          notes: [
            "its service app is built as it is, without the domain's CA (its pull_policy always would pull the image desolate made), so a build step of it that fetches from a secret's host fails its certificate check",
          ];
        },
      ],
      [
        args: [
          spec: { dockerComposeFile: "compose.yml"; service: "app" },
          dockerfile: "",
          services: { app: { image: "node:22"; platform: "linux/amd64" } },
        ],
        expected: {
          spec: { dockerComposeFile: "compose.yml"; service: "app" };
          notes: [
            "its service app is built as it is, without the domain's CA (it names the platform linux/amd64), so a build step of it that fetches from a secret's host fails its certificate check",
          ];
        },
      ],
      [
        args: [
          spec: { build: { dockerfile: "Dockerfile"; options: ["--platform=linux/amd64"] } },
          dockerfile: "FROM node:22\n",
        ],
        expected: {
          spec: { build: { dockerfile: "Dockerfile"; options: ["--platform=linux/amd64"] } };
          notes: [
            "its image is built as it is, without the domain's CA (its build.options name a platform), so a build step of it that fetches from a secret's host fails its certificate check",
          ];
        },
      ],
      [
        args: [spec: { image: "node:${localEnv:NODE}" }],
        expected: {
          spec: { image: "node:${localEnv:NODE}" };
          notes: [
            "its image node:${localEnv:NODE} is built as it is, without the domain's CA (the CLI fills in its name), so a build step of it that fetches from a secret's host fails its certificate check",
          ];
        },
      ],
      [
        args: [
          spec: { dockerComposeFile: "compose.yml"; service: "app" },
          dockerfile: "",
          services: { app: { image: "busybox" }; db: { image: "postgres:16" } },
        ],
        expected: {
          spec: { dockerComposeFile: "compose.yml"; service: "app" };
          notes: ["busybox has no trust store"];
        },
      ],
      [args: [spec: { name: "nothing" }], expected: { spec: { name: "nothing" }; notes: [] }],
      [
        args: [spec: { build: { dockerfile: "Dockerfile" } }, dockerfile: "FROM scratch\n"],
        expected: { spec: { build: { dockerfile: "Dockerfile" } }; notes: [] },
      ],
    ]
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
  const dir = `${home}/.desolate-devcontainer`;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // A domain with secrets: its proxy signs their hosts with the domain's CA, which an image's
  // build must trust (trustedBase). A domain with none: the build is as it always was.
  const pem = "/desolate/inbox/ca.pem";
  const ca = caOf(fs.existsSync(pem) ? fs.readFileSync(pem, "utf8") : "");
  const secrets = readJson<unknown>("/desolate/inbox/secrets.json", []);
  const trust =
    ca && Array.isArray(secrets) && secrets.length > 0
      ? await saying("making its images trust the domain's CA, for its secrets' hosts", () =>
          trustingSpec(
            spec,
            path.dirname(config),
            dir,
            (image) => trustedBase(image, plan.domain, ca, dir, gone),
            async (files) => {
              const read = await run(
                "docker",
                ["compose", ...files.flatMap((f) => ["-f", f]), "config", "--format", "json"],
                { cwd: path.dirname(config), timeoutMs: 60_000, signal: gone },
              );
              try {
                return read.code === 0 ? JSON.parse(read.stdout).services : null;
              } catch {
                return null;
              }
            },
          ),
        )
      : { spec, notes: [] };
  const instance = /^dsl-([a-z0-9]{1,12})-/.exec(plan.vm)?.[1];
  const merged = overrideOf(trust.spec, checkout.path, home, {
    domain: plan.domain,
    workspace: plan.workspace,
    ...(instance ? { devHostname: devHostname(instance, plan.domain, plan.workspace) } : {}),
  });
  const text = JSON.stringify(merged, null, 2);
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
  const up = await saying(
    `bringing up the devcontainer of ${checkout.repo} (its image, its features, its own commands)`,
    () =>
      run(
        "devcontainer",
        [
          "up",
          "--workspace-folder",
          checkout.path,
          "--config",
          config,
          "--override-config",
          override,
          ...noLockfile,
          ...(changed ? ["--remove-existing-container"] : []),
        ],
        { idleMs: UP_QUIET_MS, signal: gone, env: { ...process.env, DOCKER_BUILDKIT: "1" } },
      ),
  );
  // What the trust step said heads the log: a build that then fails on a certificate is
  // explained there, though the state of a failed build holds no notes.
  const log = `${trust.notes.map((note) => `desolate: ${note}\n`).join("")}${up.stderr}\n${up.stdout}`;
  fs.writeFileSync(path.join(dir, "up.log"), log);
  let result: {
    outcome?: string;
    containerId?: string;
    remoteUser?: string;
    remoteWorkspaceFolder?: string;
    message?: string;
    description?: string;
  } = {};
  try {
    result = JSON.parse(up.stdout.trim().split("\n").pop() ?? "{}");
  } catch {
    /* no result line */
  }
  if (up.code !== 0 || result.outcome !== "success" || !result.containerId) {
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
    ...trust.notes,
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
