import { homedir } from "node:os";
import { delimiter, join } from "node:path";

export function getSocketPath(): string {
  return (
    process.env.NOSTOS_SOCKET_PATH ??
    join(homedir(), ".nostos-switcher.sock")
  );
}

export function getConsumerSocketPaths(): string[] {
  if (process.env.NOSTOS_SOCKET_PATH) {
    return [process.env.NOSTOS_SOCKET_PATH];
  }
  if (process.env.NOSTOS_SOCKET_PATHS) {
    return process.env.NOSTOS_SOCKET_PATHS.split(delimiter).filter(Boolean);
  }

  return [
    getSocketPath(),
    join(homedir(), ".nostos-switcher-swift.sock")
  ];
}
