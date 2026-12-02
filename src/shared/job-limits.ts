// The JOB_* limits of one box job. The bot (src/bot/config.ts) and rs-boxd (src/box/boxd.ts) both read
// them here, so the two cannot drift apart: in boxd mode rs-boxd's values are a ceiling over the bot's.
import { int } from './config';

/** The default and the accepted range of each JOB_* variable. */
export const JOB_LIMIT_RANGES = {
  JOB_MEMORY_MB: { fallback: 1024, min: 64, max: 65_536 },
  JOB_PIDS: { fallback: 256, min: 16, max: 32_768 },
  JOB_CPU_PERCENT: { fallback: 100, min: 5, max: 6_400 },
} as const;

export interface JobLimitSettings {
  memoryBytes: number;
  pids: number;
  // Percent of one CPU (100 is one whole CPU).
  cpuPercent: number;
}

/**
 * Reads JOB_MEMORY_MB, JOB_PIDS and JOB_CPU_PERCENT. An unset or empty value takes the default; a
 * malformed or out-of-range value throws a ConfigError that names only the variable and its range.
 */
export function readJobLimits(env: Record<string, string | undefined>): JobLimitSettings {
  const read = (name: keyof typeof JOB_LIMIT_RANGES): number => {
    const { fallback, min, max } = JOB_LIMIT_RANGES[name];
    return int(env, name, fallback, min, max);
  };
  return {
    memoryBytes: read('JOB_MEMORY_MB') * 1024 * 1024,
    pids: read('JOB_PIDS'),
    cpuPercent: read('JOB_CPU_PERCENT'),
  };
}
