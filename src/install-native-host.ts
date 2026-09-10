import { chmod, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NATIVE_HOST_NAME } from "./protocol.js";

const EXTENSION_ID_PATTERN = /^[a-p]{32}$/;
const repositoryRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".."
);
const chromeRoot = join(
  homedir(),
  "Library",
  "Application Support",
  "Google",
  "Chrome"
);

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function configuredExtensionIds(): Promise<string[]> {
  const profileNames = await readdir(chromeRoot);
  const extensionIds = new Set<string>();

  for (const profileName of profileNames) {
    if (profileName !== "Default" && !profileName.startsWith("Profile ")) {
      continue;
    }

    try {
      const preferences = JSON.parse(
        await readFile(
          join(chromeRoot, profileName, "Secure Preferences"),
          "utf8"
        )
      ) as {
        extensions?: {
          settings?: Record<string, { path?: string }>;
        };
      };
      for (const [extensionId, settings] of Object.entries(
        preferences.extensions?.settings ?? {}
      )) {
        if (
          EXTENSION_ID_PATTERN.test(extensionId) &&
          settings.path &&
          resolve(settings.path) === repositoryRoot
        ) {
          extensionIds.add(extensionId);
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  }

  return [...extensionIds];
}

async function main(): Promise<void> {
  const requestedIds = process.argv.slice(2);
  if (requestedIds.some((id) => !EXTENSION_ID_PATTERN.test(id))) {
    throw new Error(
      "Extension IDs must contain exactly 32 letters in the range a-p."
    );
  }

  const extensionIds =
    requestedIds.length > 0
      ? [...new Set(requestedIds)]
      : await configuredExtensionIds();
  if (extensionIds.length === 0) {
    throw new Error(
      "Could not find this unpacked extension in Chrome. Load it first, or run: bun run install-host -- <extension-id>"
    );
  }

  const appDirectory = join(
    homedir(),
    "Library",
    "Application Support",
    "Nostos"
  );
  const launcherPath = join(appDirectory, "nostos-native-host");
  const manifestDirectory = join(
    chromeRoot,
    "NativeMessagingHosts"
  );
  const manifestPath = join(
    manifestDirectory,
    `${NATIVE_HOST_NAME}.json`
  );
  const nativeHostScript = join(
    repositoryRoot,
    "src",
    "native-host.ts"
  );

  await mkdir(appDirectory, { recursive: true });
  await mkdir(manifestDirectory, { recursive: true });
  await writeFile(
    launcherPath,
    `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(
      nativeHostScript
    )}\n`,
    "utf8"
  );
  await chmod(launcherPath, 0o755);
  await writeFile(
    manifestPath,
    `${JSON.stringify(
      {
        name: NATIVE_HOST_NAME,
        description: "Nostos Chrome-to-switcher bridge",
        path: launcherPath,
        type: "stdio",
        allowed_origins: extensionIds.map(
          (extensionId) => `chrome-extension://${extensionId}/`
        )
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  console.log(`Installed ${NATIVE_HOST_NAME} for:`);
  for (const extensionId of extensionIds) {
    console.log(`  ${extensionId}`);
  }
  console.log(`Manifest: ${manifestPath}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
