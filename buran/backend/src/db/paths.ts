import { join, resolve } from 'node:path';

export const DEFAULT_DB_PATH = resolve(
  import.meta.dirname,
  '../../data/buran.db',
);

export const dbPathFromEnv = (env: NodeJS.ProcessEnv): string => {
  const dataDir = env.BURAN_DATA_DIR;
  return dataDir ? join(dataDir, 'buran.db') : DEFAULT_DB_PATH;
};