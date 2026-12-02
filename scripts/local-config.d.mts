export function dataDirectory(env?: Record<string, string | undefined>, platform?: NodeJS.Platform): string;
export function databaseConfiguration(env?: Record<string, string | undefined>): { url: string; authToken?: string };
export function prepareDatabaseDirectory(config: { url: string }): void;
