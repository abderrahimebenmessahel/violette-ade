import assert from "node:assert/strict";
import { delimiter, dirname } from "node:path";
import test from "node:test";
import {
  buildChildEnvironment,
  COMMAND_ENV_ALLOWLIST_POSIX,
  COMMAND_ENV_ALLOWLIST_WINDOWS,
  createCommandExecutor,
} from "../src/index.ts";
import {
  FakeCommandBlobs,
  isWindows,
  makeRequest,
  makeWorktree,
  testHostEnv,
  writeScript,
} from "./helpers.ts";

test("Windows allowlist contains exactly the ADR list", () => {
  assert.deepEqual([...COMMAND_ENV_ALLOWLIST_WINDOWS], [
    "PATH",
    "PATHEXT",
    "SystemRoot",
    "WINDIR",
    "SystemDrive",
    "ComSpec",
    "USERPROFILE",
    "USERNAME",
    "USERDOMAIN",
    "APPDATA",
    "LOCALAPPDATA",
    "TEMP",
    "TMP",
  ]);
});

test("POSIX allowlist contains exactly the ADR list", () => {
  assert.deepEqual([...COMMAND_ENV_ALLOWLIST_POSIX], [
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TZ",
    "TMPDIR",
  ]);
});

test("buildChildEnvironment builds a fresh allowlisted environment and drops secrets", () => {
  const hostEnv: NodeJS.ProcessEnv = {
    PATH: "/usr/bin",
    HOME: "/home/tester",
    USER: "tester",
    LANG: "C.UTF-8",
    TZ: "UTC",
    VIOLETTE_TOKEN: "violette-secret",
    NOVAADE_TOKEN: "novaade-secret",
    OPENAI_API_KEY: "sk-test-openai-secret",
    ANTHROPIC_API_KEY: "sk-ant-test-secret",
    AWS_SECRET_ACCESS_KEY: "aws-secret",
    HTTP_PROXY: "http://proxy:8080",
    HTTPS_PROXY: "https://proxy:8443",
    ALL_PROXY: "socks5://proxy:1080",
    npm_config_registry: "https://registry.example",
    SSH_AUTH_SOCK: "/tmp/ssh.sock",
    GPG_AGENT_INFO: "/tmp/gpg.sock",
    NODE_OPTIONS: "--require /tmp/evil.js",
  };
  const child = buildChildEnvironment("linux", hostEnv);
  assert.deepEqual(child, {
    PATH: "/usr/bin",
    HOME: "/home/tester",
    USER: "tester",
    LANG: "C.UTF-8",
    TZ: "UTC",
  });
  assert.equal("VIOLETTE_TOKEN" in child, false);
  assert.equal("OPENAI_API_KEY" in child, false);
  assert.equal("HTTP_PROXY" in child, false);
  assert.equal("SSH_AUTH_SOCK" in child, false);
  assert.equal("NODE_OPTIONS" in child, false);
});

test("POSIX matching is exact (case variants are dropped)", () => {
  const child = buildChildEnvironment("linux", {
    path: "/lower",
    home: "/home/lower",
    Path: "/mixed",
    PATH: "/upper",
  });
  assert.deepEqual(child, { PATH: "/upper" });
});

test("Windows matching is case-insensitive and emits canonical allowlist names", () => {
  const child = buildChildEnvironment("win32", {
    Path: "C:\\Windows\\System32",
    systemroot: "C:\\Windows",
    temp: "C:\\Temp",
    Tmp: "C:\\Temp2",
    "VioLette_E2E": "1",
    "node_options": "--inspect",
    "http_proxy": "http://proxy:8080",
    "OPENAI_API_KEY": "sk-secret",
    "SSH_AUTH_SOCK": "\\\\.\\pipe\\ssh",
    "GPG_AGENT_INFO": "C:\\gpg",
    "npm_config_token": "npm-secret",
  });
  assert.deepEqual(child, {
    PATH: "C:\\Windows\\System32",
    SystemRoot: "C:\\Windows",
    TEMP: "C:\\Temp",
    TMP: "C:\\Temp2",
  });
});

test("Windows exact allowlist key wins over a case variant when both exist", () => {
  const child = buildChildEnvironment("win32", {
    PATH: "C:\\exact",
    Path: "C:\\mixed",
    TEMP: "C:\\exact-temp",
    temp: "C:\\lower-temp",
  });
  assert.deepEqual(child, { PATH: "C:\\exact", TEMP: "C:\\exact-temp" });
});

test("child environment omits allowlisted names not present in the host env", () => {
  const child = buildChildEnvironment("win32", { PATH: "C:\\Windows" });
  assert.deepEqual(child, { PATH: "C:\\Windows" });
  const posix = buildChildEnvironment("linux", {});
  assert.deepEqual(posix, {});
});

async function assertRealEnvIsolation(options: {
  platform: NodeJS.Platform;
  hostEnv: NodeJS.ProcessEnv;
  expectedKeys: readonly string[];
  /** Values expected for allowlisted canonical keys. */
  expectedValues: Record<string, string>;
  /** Platform-injected standard variables that are not inherited secrets. */
  platformInjectedKeys?: readonly string[];
}): Promise<void> {
  const worktree = makeWorktree("violette-cmd-env-");
  try {
    writeScript(
      worktree.root,
      "print-env.js",
      "process.stdout.write(JSON.stringify(process.env));",
    );
    const executor = createCommandExecutor({
      hostEnv: options.hostEnv,
    });
    const blobs = new FakeCommandBlobs();
    const outcome = await executor.execute(
      makeRequest(worktree.root, "node print-env.js", {
        timeoutMs: 10_000,
        blobs,
      }),
    );
    assert.equal(outcome.status, "finished");
    const summary = outcome.command;
    assert.ok(summary !== null);
    const childEnv = JSON.parse(
      blobs.bytesFor(summary.stdout.blob).toString("utf8"),
    ) as Record<string, string>;

    const injected = new Set(options.platformInjectedKeys ?? []);
    const allowlisted = new Set<string>(options.expectedKeys);
    const unexpected = Object.keys(childEnv).filter(
      (key) => !allowlisted.has(key) && !injected.has(key),
    );
    assert.deepEqual(
      unexpected,
      [],
      "child sees only allowlisted variables plus known platform-injected ones",
    );
    for (const key of options.expectedKeys) {
      assert.equal(
        Object.hasOwn(childEnv, key),
        true,
        `expected allowlisted variable ${key}`,
      );
      assert.equal(
        childEnv[key],
        options.expectedValues[key],
        `allowlisted variable ${key} keeps the inherited value`,
      );
    }
    assert.equal(Object.keys(childEnv).length, allowlisted.size + injected.size);

    const serialized = JSON.stringify(childEnv);
    for (const forbidden of [
      "violette-secret",
      "novaade-secret",
      "sk-openai-secret",
      "aws-secret-value",
      "http://proxy:8080",
      "https://proxy:8443",
      "socks5://proxy:1080",
      "registry.example",
      "ssh.sock",
      "gpg.sock",
      "--require /tmp/evil.js",
      "case-secret",
      "npm-secret",
      "provider-secret",
    ]) {
      assert.equal(
        serialized.includes(forbidden),
        false,
        `child env leaked ${forbidden}`,
      );
    }
    for (const forbiddenKey of [
      "VIOLETTE_TOKEN",
      "NOVAADE_TOKEN",
      "OPENAI_API_KEY",
      "AWS_SECRET_ACCESS_KEY",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "NO_PROXY",
      "npm_config_registry",
      "npm_config_token",
      "SSH_AUTH_SOCK",
      "GPG_AGENT_INFO",
      "NODE_OPTIONS",
      "provider_secret",
    ]) {
      assert.equal(
        Object.keys(childEnv).some(
          (key) => key.toLowerCase() === forbiddenKey.toLowerCase(),
        ),
        false,
        `child env leaked key ${forbiddenKey}`,
      );
    }
  } finally {
    worktree.cleanup();
  }
}

test(
  "real Windows child sees only allowlisted variables (case variants included)",
  { skip: !isWindows },
  async () => {
    const nodeDir = dirname(process.execPath);
    const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
    const hostEnv: NodeJS.ProcessEnv = {
      // Mixed-case canonical Windows environment keys.
      Path: `${nodeDir}${delimiter}${systemRoot}\\System32`,
      systemroot: systemRoot,
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
      SystemDrive: "C:",
      ComSpec: `${systemRoot}\\System32\\cmd.exe`,
      WINDIR: systemRoot,
      USERPROFILE: "C:\\Users\\tester",
      USERNAME: "tester",
      USERDOMAIN: "DOMAIN",
      APPDATA: "C:\\Users\\tester\\AppData\\Roaming",
      LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local",
      TEMP: "C:\\Temp",
      TMP: "C:\\Temp",
      // Forbidden values:
      VIOLETTE_TOKEN: "violette-secret",
      "VioLette_E2E": "case-secret",
      NOVAADE_TOKEN: "novaade-secret",
      OPENAI_API_KEY: "sk-openai-secret",
      AWS_ACCESS_KEY_ID: "AKIA1234567890ABCDEF",
      AWS_SECRET_ACCESS_KEY: "aws-secret-value",
      HTTP_PROXY: "http://proxy:8080",
      HTTPS_PROXY: "https://proxy:8443",
      ALL_PROXY: "socks5://proxy:1080",
      NO_PROXY: "localhost",
      npm_config_registry: "https://registry.example",
      npm_config_token: "npm-secret",
      SSH_AUTH_SOCK: "\\\\.\\pipe\\ssh.sock",
      GPG_AGENT_INFO: "C:\\gpg.sock",
      NODE_OPTIONS: "--require /tmp/evil.js",
      node_options: "--inspect",
      provider_secret: "provider-secret",
    };
    await assertRealEnvIsolation({
      platform: "win32",
      hostEnv,
      expectedKeys: [...COMMAND_ENV_ALLOWLIST_WINDOWS],
      expectedValues: {
        PATH: `${nodeDir}${delimiter}${systemRoot}\\System32`,
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
        SystemRoot: systemRoot,
        WINDIR: systemRoot,
        SystemDrive: "C:",
        ComSpec: `${systemRoot}\\System32\\cmd.exe`,
        USERPROFILE: "C:\\Users\\tester",
        USERNAME: "tester",
        USERDOMAIN: "DOMAIN",
        APPDATA: "C:\\Users\\tester\\AppData\\Roaming",
        LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local",
        TEMP: "C:\\Temp",
        TMP: "C:\\Temp",
      },
      // cmd.exe synthesizes these standard non-secret variables when absent
      // from the inherited allowlist; Node on Windows also preserves standard
      // OS variables such as HOMEDRIVE/HOMEPATH/LOGONSERVER.
      platformInjectedKeys: ["HOMEDRIVE", "HOMEPATH", "LOGONSERVER", "PROMPT"],
    });
  },
);

test(
  "real POSIX child sees only allowlisted variables (exact matching)",
  { skip: isWindows },
  async () => {
    const nodeDir = dirname(process.execPath);
    const hostEnv: NodeJS.ProcessEnv = {
      PATH: `${nodeDir}:/usr/bin:/bin`,
      HOME: "/home/tester",
      USER: "tester",
      LOGNAME: "tester",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      LC_CTYPE: "C.UTF-8",
      TZ: "UTC",
      TMPDIR: "/tmp",
      VIOLETTE_TOKEN: "violette-secret",
      NOVAADE_TOKEN: "novaade-secret",
      OPENAI_API_KEY: "sk-openai-secret",
      AWS_SECRET_ACCESS_KEY: "aws-secret-value",
      HTTP_PROXY: "http://proxy:8080",
      HTTPS_PROXY: "https://proxy:8443",
      ALL_PROXY: "socks5://proxy:1080",
      npm_config_registry: "https://registry.example",
      npm_config_token: "npm-secret",
      SSH_AUTH_SOCK: "/tmp/ssh.sock",
      GPG_AGENT_INFO: "/tmp/gpg.sock",
      NODE_OPTIONS: "--require /tmp/evil.js",
      provider_secret: "provider-secret",
      path: "/lowercase-path",
      home: "/lowercase-home",
    };
    await assertRealEnvIsolation({
      platform: "linux",
      hostEnv,
      expectedKeys: [...COMMAND_ENV_ALLOWLIST_POSIX],
      expectedValues: {
        PATH: `${nodeDir}:/usr/bin:/bin`,
        HOME: "/home/tester",
        USER: "tester",
        LOGNAME: "tester",
        LANG: "C.UTF-8",
        LC_ALL: "C.UTF-8",
        LC_CTYPE: "C.UTF-8",
        TZ: "UTC",
        TMPDIR: "/tmp",
      },
    });
  },
);
