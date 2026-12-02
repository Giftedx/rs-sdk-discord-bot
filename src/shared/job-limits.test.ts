import { describe, expect, test } from 'bun:test';
import { JOB_LIMIT_RANGES, readJobLimits } from './job-limits';

const MiB = 1024 * 1024;

describe('readJobLimits', () => {
  test('an unset or empty JOB_* value takes its default', () => {
    expect(readJobLimits({})).toEqual({ memoryBytes: 1024 * MiB, pids: 256, cpuPercent: 100 });
    expect(readJobLimits({ JOB_MEMORY_MB: '', JOB_PIDS: ' ', JOB_CPU_PERCENT: '' }))
      .toEqual({ memoryBytes: 1024 * MiB, pids: 256, cpuPercent: 100 });
    expect(readJobLimits({ JOB_MEMORY_MB: '2048', JOB_PIDS: '512', JOB_CPU_PERCENT: '50' }))
      .toEqual({ memoryBytes: 2048 * MiB, pids: 512, cpuPercent: 50 });
  });

  test('each JOB_* value is a whole number in its range, and an error names only the variable', () => {
    expect(JOB_LIMIT_RANGES).toEqual({
      JOB_MEMORY_MB: { fallback: 1024, min: 64, max: 65_536 },
      JOB_PIDS: { fallback: 256, min: 16, max: 32_768 },
      JOB_CPU_PERCENT: { fallback: 100, min: 5, max: 6_400 },
    });
    for (const [name, { min, max }] of Object.entries(JOB_LIMIT_RANGES)) {
      expect(() => readJobLimits({ [name]: String(min) })).not.toThrow();
      expect(() => readJobLimits({ [name]: String(max) })).not.toThrow();
      for (const bad of [String(min - 1), String(max + 1), `${min}.5`, 'lots']) {
        let message = '';
        try {
          readJobLimits({ [name]: bad });
        } catch (err) {
          message = (err as Error).message;
        }
        expect(message).toMatch(new RegExp(`^${name} must be an? (?:integer|number) from ${min} to ${max}$`));
      }
    }
  });
});
