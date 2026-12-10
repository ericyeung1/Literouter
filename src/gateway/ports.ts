export const DEFAULT_DOCKER_GUI_PORT = 18430;
export const DEFAULT_PROXY_PORT = 18440;

/**
 * Well-known development, web, database, and LLM tool ports blocked to prevent port collisions.
 */
export const COMMON_PORTS_BLOCKLIST = new Set<number>([
  2000, 3000, 3001, 3306, 4000, 4200, 4321, 5000, 5001, 5173, 5174, 5432, 6379, 8000, 8001,
  8080, 8081, 8443, 8888, 9000, 9090, 11434, 27017,
]);

export function isCommonPort(port: number): boolean {
  return COMMON_PORTS_BLOCKLIST.has(port);
}

/**
 * Picks a random uncommon, unprivileged port in 15000..48999 outside the common ports list.
 */
export function pickRandomUncommonPort(excludePorts: number[] = []): number {
  const excluded = new Set(excludePorts);
  for (let attempt = 0; attempt < 120; attempt++) {
    const candidate = 15000 + Math.floor(Math.random() * 34000);
    if (!COMMON_PORTS_BLOCKLIST.has(candidate) && !excluded.has(candidate)) {
      return candidate;
    }
  }
  return excluded.has(DEFAULT_PROXY_PORT) ? 24840 : DEFAULT_PROXY_PORT;
}

/**
 * Validates the dedicated external API proxy port:
 * must be unprivileged (1024..65535), not a common/conflicting port, and distinct from GUI ports.
 */
export function validateProxyPort(
  rawPort: unknown,
  mainPort = 3000,
  dockerGuiPort?: number,
): { valid: boolean; port?: number; reason?: string } {
  const num = typeof rawPort === 'number' ? rawPort : Number(rawPort);
  if (!Number.isInteger(num) || num < 1024 || num > 65535) {
    return { valid: false, reason: 'Proxy port must be an integer between 1024 and 65535.' };
  }
  if (COMMON_PORTS_BLOCKLIST.has(num)) {
    return {
      valid: false,
      reason: `Port ${num} is a common port and is blocked to avoid conflicts. Pick an uncommon port such as ${DEFAULT_PROXY_PORT} or 24810.`,
    };
  }
  if (num === mainPort) {
    return {
      valid: false,
      reason: `Proxy port must differ from the active Web GUI port (${mainPort}).`,
    };
  }
  if (dockerGuiPort !== undefined && num === dockerGuiPort) {
    return {
      valid: false,
      reason: `Proxy port must differ from the Docker Web GUI port (${dockerGuiPort}).`,
    };
  }
  return { valid: true, port: num };
}

/**
 * Validates the Docker exported Web GUI port (unprivileged, uncommon, and distinct from proxyPort).
 */
export function validateDockerGuiPort(
  rawPort: unknown,
  proxyPort?: number,
): { valid: boolean; port?: number; reason?: string } {
  const num = typeof rawPort === 'number' ? rawPort : Number(rawPort);
  if (!Number.isInteger(num) || num < 1024 || num > 65535) {
    return { valid: false, reason: 'Docker GUI port must be an integer between 1024 and 65535.' };
  }
  if (COMMON_PORTS_BLOCKLIST.has(num)) {
    return {
      valid: false,
      reason: `Port ${num} is a common port and is blocked to avoid conflicts. Pick an uncommon port such as ${DEFAULT_DOCKER_GUI_PORT} or 24800.`,
    };
  }
  if (proxyPort !== undefined && num === proxyPort) {
    return {
      valid: false,
      reason: `Docker GUI port must differ from the External API Proxy port (${proxyPort}).`,
    };
  }
  return { valid: true, port: num };
}
